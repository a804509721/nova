"""Web tools for DevAgent.

Provides:
  - WebSearchTool: Search the web using configurable backends
  - WebFetchTool: Fetch and extract web page content (HTML → markdown)
  - URLExtractTool: Extract links from HTML content
"""

from __future__ import annotations

import logging
import os
import re
from typing import Any
from urllib.parse import urljoin, urlparse

from nova_kernel.core.interfaces import Tool, ToolResult

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _html_to_markdown(html: str) -> str:
    """Simple HTML to markdown conversion without external dependencies.

    Handles common tags: headings, paragraphs, links, bold, italic, code,
    lists, blockquotes, pre blocks, images.
    """
    import re

    text = html

    # Remove script and style tags
    text = re.sub(r'<script[^>]*>.*?</script>', '', text, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r'<style[^>]*>.*?</style>', '', text, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r'<!--.*?-->', '', text, flags=re.DOTALL)

    # Headings
    for i in range(6, 0, -1):
        text = re.sub(rf'<h{i}[^>]*>(.*?)</h{i}>', rf'\n{"#" * i} \1\n', text, flags=re.IGNORECASE)

    # Bold / Strong
    text = re.sub(r'<(?:strong|b)[^>]*>(.*?)</(?:strong|b)>', r'**\1**', text, flags=re.IGNORECASE)

    # Italic / Em
    text = re.sub(r'<(?:em|i)[^>]*>(.*?)</(?:em|i)>', r'*\1*', text, flags=re.IGNORECASE)

    # Code blocks
    text = re.sub(r'<pre[^>]*><code[^>]*>(.*?)</code></pre>', r'\n```\n\1\n```\n', text, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r'<pre[^>]*>(.*?)</pre>', r'\n```\n\1\n```\n', text, flags=re.DOTALL | re.IGNORECASE)

    # Inline code
    text = re.sub(r'<code[^>]*>(.*?)</code>', r'`\1`', text, flags=re.IGNORECASE)

    # Links
    text = re.sub(r'<a[^>]*href="([^"]*)"[^>]*>(.*?)</a>', r'[\2](\1)', text, flags=re.IGNORECASE)

    # Images
    text = re.sub(r'<img[^>]*alt="([^"]*)"[^>]*src="([^"]*)"[^>]*/?>', r'![\1](\2)', text, flags=re.IGNORECASE)
    text = re.sub(r'<img[^>]*src="([^"]*)"[^>]*alt="([^"]*)"[^>]*/?>', r'![\2](\1)', text, flags=re.IGNORECASE)
    text = re.sub(r'<img[^>]*src="([^"]*)"[^>]*/?>', r'![](\1)', text, flags=re.IGNORECASE)

    # Blockquotes
    text = re.sub(r'<blockquote[^>]*>(.*?)</blockquote>', lambda m: '\n> ' + m.group(1).strip().replace('\n', '\n> ') + '\n', text, flags=re.DOTALL | re.IGNORECASE)

    # List items
    text = re.sub(r'<li[^>]*>(.*?)</li>', r'\n- \1', text, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r'<(?:ul|ol)[^>]*>', '\n', text, flags=re.IGNORECASE)
    text = re.sub(r'</(?:ul|ol)[^>]*>', '\n', text, flags=re.IGNORECASE)

    # Horizontal rule
    text = re.sub(r'<hr[^>]*/?>', '\n---\n', text, flags=re.IGNORECASE)

    # Line breaks
    text = re.sub(r'<br[^>]*/?>', '\n', text, flags=re.IGNORECASE)

    # Paragraphs
    text = re.sub(r'<p[^>]*>(.*?)</p>', r'\n\1\n', text, flags=re.DOTALL | re.IGNORECASE)

    # Divs
    text = re.sub(r'<div[^>]*>(.*?)</div>', r'\n\1\n', text, flags=re.DOTALL | re.IGNORECASE)

    # Remove remaining HTML tags
    text = re.sub(r'<[^>]+>', '', text)

    # Decode HTML entities
    text = text.replace('&amp;', '&')
    text = text.replace('&lt;', '<')
    text = text.replace('&gt;', '>')
    text = text.replace('&quot;', '"')
    text = text.replace('&#39;', "'")
    text = text.replace('&nbsp;', ' ')
    text = re.sub(r'&#(\d+);', lambda m: chr(int(m.group(1))), text)

    # Clean up whitespace
    text = re.sub(r'\n{3,}', '\n\n', text)
    text = text.strip()

    return text


def _extract_text_from_html(html: str) -> str:
    """Extract plain text from HTML."""
    import re
    text = re.sub(r'<script[^>]*>.*?</script>', '', html, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r'<style[^>]*>.*?</style>', '', text, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r'<[^>]+>', ' ', text)
    text = re.sub(r'\s+', ' ', text)
    text = text.replace('&amp;', '&').replace('&lt;', '<').replace('&gt;', '>').replace('&quot;', '"')
    return text.strip()


# =========================================================================
# 1. WebSearchTool
# =========================================================================

class WebSearchTool(Tool):
    """Search the web using configurable backends (DuckDuckGo, SearXNG, etc.)."""

    def name(self) -> str:
        return "web_search"

    def description(self) -> str:
        return (
            "Search the web for information. Returns a list of search results with "
            "titles, URLs, and snippets. Uses DuckDuckGo by default (no API key required). "
            "Set SEARXNG_URL env var for SearXNG backend."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Search query string",
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum number of results to return (default: 5, max: 20)",
                    "default": 5,
                    "maximum": 20,
                },
                "backend": {
                    "type": "string",
                    "enum": ["duckduckgo", "searxng"],
                    "description": "Search backend to use (default: duckduckgo)",
                    "default": "duckduckgo",
                },
            },
            "required": ["query"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        query = args["query"]
        limit = min(args.get("limit", 5), 20)
        backend = args.get("backend", "duckduckgo")

        if backend == "searxng":
            return await self._search_searxng(query, limit)
        else:
            return await self._search_duckduckgo(query, limit)

    async def _search_duckduckgo(self, query: str, limit: int) -> ToolResult:
        """Search using DuckDuckGo Lite (no API key required)."""
        try:
            import httpx
        except ImportError:
            return ToolResult(content="httpx is required for web search. Install with: pip install httpx", is_error=True)

        try:
            async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                response = await client.get(
                    "https://lite.duckduckgo.com/lite/",
                    params={"q": query},
                    headers={"User-Agent": "Mozilla/5.0 (compatible; DevAgent/1.0)"},
                )
                response.raise_for_status()
                html = response.text

            # Parse results from DDG Lite HTML
            results = self._parse_ddg_lite(html, limit)

            if not results:
                return ToolResult(content=f"No results found for: {query}")

            lines = [f"Search results for: {query}\n"]
            for i, r in enumerate(results, 1):
                lines.append(f"{i}. {r['title']}")
                lines.append(f"   URL: {r['url']}")
                if r.get('snippet'):
                    lines.append(f"   {r['snippet']}")
                lines.append("")

            return ToolResult(content='\n'.join(lines))

        except Exception as e:
            return ToolResult(content=f"Search failed: {e}", is_error=True)

    def _parse_ddg_lite(self, html: str, limit: int) -> list[dict]:
        """Parse DuckDuckGo Lite HTML to extract results."""
        import re

        results = []

        # DDG Lite uses <a> tags with class="result-link" for URLs
        # and <td> tags with class="result-snippet" for snippets
        link_pattern = re.compile(
            r'<a[^>]*class="result-link"[^>]*href="([^"]*)"[^>]*>(.*?)</a>',
            re.DOTALL | re.IGNORECASE
        )
        snippet_pattern = re.compile(
            r'<td[^>]*class="result-snippet"[^>]*>(.*?)</td>',
            re.DOTALL | re.IGNORECASE
        )

        links = link_pattern.findall(html)
        snippets = snippet_pattern.findall(html)

        for i, (url, title) in enumerate(links[:limit]):
            snippet = _extract_text_from_html(snippets[i]) if i < len(snippets) else ""
            results.append({
                "title": _extract_text_from_html(title),
                "url": url,
                "snippet": snippet[:200],
            })

        # Fallback: try generic link extraction
        if not results:
            link_pattern2 = re.compile(
                r'<a[^>]*href="(https?://[^"]*)"[^>]*>(.*?)</a>',
                re.DOTALL | re.IGNORECASE
            )
            seen = set()
            for url, title in link_pattern2.findall(html):
                if url in seen or 'duckduckgo.com' in url:
                    continue
                seen.add(url)
                title_text = _extract_text_from_html(title)
                if title_text and len(title_text) > 5:
                    results.append({"title": title_text, "url": url, "snippet": ""})
                    if len(results) >= limit:
                        break

        return results

    async def _search_searxng(self, query: str, limit: int) -> ToolResult:
        """Search using SearXNG instance."""
        searxng_url = os.environ.get("SEARXNG_URL", "")
        if not searxng_url:
            return ToolResult(
                content="SEARXNG_URL environment variable not set. "
                        "Set it to your SearXNG instance URL (e.g., http://localhost:8888)",
                is_error=True,
            )

        try:
            import httpx
        except ImportError:
            return ToolResult(content="httpx is required", is_error=True)

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                response = await client.get(
                    f"{searxng_url}/search",
                    params={
                        "q": query,
                        "format": "json",
                        "pageno": 1,
                    },
                )
                response.raise_for_status()
                data = response.json()

            results = data.get("results", [])[:limit]
            if not results:
                return ToolResult(content=f"No results found for: {query}")

            lines = [f"Search results for: {query}\n"]
            for i, r in enumerate(results, 1):
                lines.append(f"{i}. {r.get('title', 'No title')}")
                lines.append(f"   URL: {r.get('url', 'N/A')}")
                if r.get('content'):
                    lines.append(f"   {r['content'][:200]}")
                lines.append("")

            return ToolResult(content='\n'.join(lines))

        except Exception as e:
            return ToolResult(content=f"SearXNG search failed: {e}", is_error=True)


# =========================================================================
# 2. WebFetchTool
# =========================================================================

class WebFetchTool(Tool):
    """Fetch web page content and convert to markdown."""

    def name(self) -> str:
        return "web_fetch"

    def description(self) -> str:
        return (
            "Fetch a web page and extract its content. Returns the page content "
            "converted to markdown by default. Supports plain text mode too. "
            "Handles redirects and follows links."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "url": {
                    "type": "string",
                    "description": "URL to fetch",
                },
                "format": {
                    "type": "string",
                    "enum": ["markdown", "text", "html"],
                    "description": "Output format: 'markdown' (default), 'text' (plain), or 'html' (raw)",
                    "default": "markdown",
                },
                "max_length": {
                    "type": "integer",
                    "description": "Maximum content length in characters (default: 10000)",
                    "default": 10000,
                },
            },
            "required": ["url"],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        url = args["url"]
        fmt = args.get("format", "markdown")
        max_length = args.get("max_length", 10000)

        # Validate URL
        parsed = urlparse(url)
        if not parsed.scheme or not parsed.netloc:
            return ToolResult(content=f"Invalid URL: {url}", is_error=True)

        # Safety check: only http/https
        if parsed.scheme not in ("http", "https"):
            return ToolResult(content=f"Unsupported scheme: {parsed.scheme} (only http/https)", is_error=True)

        try:
            import httpx
        except ImportError:
            return ToolResult(content="httpx is required for web fetch. Install with: pip install httpx", is_error=True)

        try:
            async with httpx.AsyncClient(
                timeout=20.0,
                follow_redirects=True,
                max_redirects=5,
            ) as client:
                response = await client.get(
                    url,
                    headers={
                        "User-Agent": "Mozilla/5.0 (compatible; DevAgent/1.0)",
                        "Accept": "text/html,application/xhtml+xml,*/*",
                    },
                )
                response.raise_for_status()

            content_type = response.headers.get("content-type", "")
            html = response.text

            if fmt == "html":
                content = html[:max_length]
            elif fmt == "text":
                content = _extract_text_from_html(html)[:max_length]
            else:
                content = _html_to_markdown(html)[:max_length]

            # Truncation notice
            total_len = len(content)
            if total_len >= max_length:
                content += f"\n\n... (truncated at {max_length} chars of {total_len} total)"

            header = f"URL: {url}\nContent-Type: {content_type}\n"
            return ToolResult(content=f"{header}\n{content}")

        except httpx.HTTPStatusError as e:
            return ToolResult(content=f"HTTP error {e.response.status_code}: {url}", is_error=True)
        except httpx.ConnectError:
            return ToolResult(content=f"Connection failed: {url}", is_error=True)
        except httpx.TimeoutException:
            return ToolResult(content=f"Request timed out: {url}", is_error=True)
        except Exception as e:
            return ToolResult(content=f"Fetch failed: {e}", is_error=True)


# =========================================================================
# 3. URLExtractTool
# =========================================================================

class URLExtractTool(Tool):
    """Extract links from HTML content."""

    def name(self) -> str:
        return "extract_urls"

    def description(self) -> str:
        return (
            "Extract URLs from HTML content or a web page. Can process raw HTML "
            "or fetch a URL first. Filters by pattern and returns deduplicated links."
        )

    def parameters_schema(self) -> dict:
        return {
            "type": "object",
            "properties": {
                "url": {
                    "type": "string",
                    "description": "URL to fetch and extract links from",
                },
                "html": {
                    "type": "string",
                    "description": "Raw HTML content to extract links from (alternative to url)",
                },
                "filter_pattern": {
                    "type": "string",
                    "description": "Regex pattern to filter URLs (e.g., '\\.pdf$' for PDFs)",
                },
                "include_text": {
                    "type": "boolean",
                    "description": "Include link text in output (default: true)",
                    "default": True,
                },
                "base_url": {
                    "type": "string",
                    "description": "Base URL for resolving relative links",
                },
            },
            "required": [],
        }

    async def execute(self, args: dict[str, Any], context: dict[str, Any]) -> ToolResult:
        url = args.get("url")
        html_content = args.get("html")
        filter_pattern = args.get("filter_pattern")
        include_text = args.get("include_text", True)
        base_url = args.get("base_url", url)

        # Fetch if URL provided
        if url and not html_content:
            try:
                import httpx
            except ImportError:
                return ToolResult(content="httpx is required to fetch URLs", is_error=True)

            try:
                async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
                    response = await client.get(
                        url,
                        headers={"User-Agent": "Mozilla/5.0 (compatible; DevAgent/1.0)"},
                    )
                    response.raise_for_status()
                    html_content = response.text
                    if not base_url:
                        base_url = str(response.url)
            except Exception as e:
                return ToolResult(content=f"Failed to fetch {url}: {e}", is_error=True)

        if not html_content:
            return ToolResult(content="Provide either 'url' or 'html' parameter", is_error=True)

        # Extract links
        import re
        link_pattern = re.compile(
            r'<a[^>]*href="([^"]*)"[^>]*>(.*?)</a>',
            re.DOTALL | re.IGNORECASE
        )

        raw_links = link_pattern.findall(html_content)

        # Process and deduplicate
        seen = set()
        links = []
        regex = re.compile(filter_pattern) if filter_pattern else None

        for href, text in raw_links:
            # Resolve relative URLs
            if base_url and not href.startswith(('http://', 'https://', 'mailto:', 'javascript:', '#')):
                href = urljoin(base_url, href)

            # Skip anchors, javascript, mailto
            if href.startswith(('#', 'javascript:', 'mailto:')):
                continue

            # Apply filter
            if regex and not regex.search(href):
                continue

            if href in seen:
                continue
            seen.add(href)

            text_clean = _extract_text_from_html(text).strip()
            links.append({
                "url": href,
                "text": text_clean if include_text else "",
            })

        if not links:
            return ToolResult(content=f"No links found{' matching filter' if filter_pattern else ''}")

        # Format output
        lines = [f"Found {len(links)} links:\n"]
        for link in links[:100]:  # Limit to 100
            if include_text and link["text"]:
                lines.append(f"  [{link['text'][:60]}] {link['url']}")
            else:
                lines.append(f"  {link['url']}")

        if len(links) > 100:
            lines.append(f"\n... and {len(links) - 100} more links")

        return ToolResult(content='\n'.join(lines))
