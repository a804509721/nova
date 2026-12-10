import re, sys, os
p = sys.argv[1] if len(sys.argv) > 1 else '/home/ubuntu/nova/workspace/post-daily.md'
kind = sys.argv[2] if len(sys.argv) > 2 else 'code'
if not os.path.exists(p):
    print('FAIL 文件不存在'); sys.exit(1)
s = open(p, encoding='utf-8').read()
han = len(re.findall(r'[\u4e00-\u9fff]', s))
h1 = re.findall(r'^# (.+)$', s, re.M)
h2 = re.findall(r'^## (.+)$', s, re.M)
code_blocks = len(re.findall(r'```', s)) // 2
bold = len(re.findall(r'\*\*[^*]+\*\*', s))
print(f'文件: {p}  方向: {kind}')
print(f'字节: {len(s.encode("utf-8"))}  汉字: {han}  行数: {s.count(chr(10))+1}')
print(f'H1: {h1[:2]}')
print(f'小节({len(h2)}): {h2[:6]}')
print(f'代码块: {code_blocks}  加粗句: {bold}')

# 安全扫描（所有方向通用）
# 通配/回环/广播地址是代码报错里的常见字面量（如 EADDRINUSE 0.0.0.0:53988），
# 不是真实主机 IP，不计入敏感串；只拦真正的公网 IP。
IP_LOOPBACK = {'0.0.0.0', '127.0.0.1', '255.255.255.255', 'localhost'}
# 来源小节里的 URL 参数（如微信文章的 32 位 sn）是正常的文章标识，不是密钥；
# 扫描前把 URL 整段剔除，只对正文做敏感串检测。
scan_text = re.sub(r'https?://[^\s)）"\']+', '', s)
secrets = []
for pat, label in [(r'\bwx[0-9a-f]{16}\b', 'appid'),
                   (r'\b\w{32,}\b', '长串(token?)'),
                   (r'\b\d{1,3}(?:\.\d{1,3}){3}\b', 'IP'),
                   (r'1[3-9]\d{9}', '手机号'),
                   (r'[\w.+-]+@[\w-]+\.[\w-]+', '邮箱')]:
    for m in re.findall(pat, scan_text):
        if label == 'IP' and m in IP_LOOPBACK:
            continue
        secrets.append((label, m[:20]))
if secrets:
    print('安全扫描: FAIL 发现疑似敏感串', secrets[:8])
else:
    print('安全扫描: PASS 无敏感串')

# 分方向硬校验
if kind in ('model', 'news', 'wb'):
    # 外部题材：必须有来源小节 + 完整 URL + 抓取日期，禁止凭记忆编造
    has_src_section = bool(re.search(r'^#{1,3}\s*信息来源|来源[:：]|^#{1,3}\s*参考', s, re.M))
    urls = re.findall(r'https?://[^\s)）"\']+', s)
    # 日期形如 2026-12-09 / 2026年12月9日
    dates = re.findall(r'20\d{2}[-/年]\s*\d{1,2}\s*[-/月]?\s*\d{0,2}', s)
    print(f'来源校验: 来源小节={"YES" if has_src_section else "NO"}  URL数={len(urls)}  日期数={len(dates)}')
    if not has_src_section or len(urls) < 1 or len(dates) < 1:
        print('FAIL 外部题材缺少来源小节/URL/抓取日期——疑似凭记忆编造，打回重写')
    # 外部题材不该出现大段源码（那是 code 方向的事），但不强制
else:
    # 源码方向：真实性抽样（沿用旧逻辑，指向 crash-guard 常量）
    src_path = '/home/ubuntu/nova/apps/shell/src/crash-guard.js'
    if os.path.exists(src_path):
        src = open(src_path, encoding='utf-8').read()
        consts = re.findall(r'CRASH_(?:WINDOW_MS|LIMIT)\s*=\s*\d+', src)
        print('源码真实常量:', consts)
        for c in consts:
            name, val = c.split('=')
            print(f'  文中提到 {name.strip()} 的值 {val.strip()}:',
                  'YES' if val.strip() in s else 'NO')

print('字数判定:', 'PASS' if 1600 <= han <= 2600 else 'WARN 超出建议区间')
