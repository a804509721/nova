"""`python -m nova_kernel.core.code_agent.impact` 入口。

薄壳，逻辑全在 impact_analyzer。单独开文件是因为 -m 需要一个真模块。
"""

import sys

from nova_kernel.core.code_agent.impact_analyzer import _main

if __name__ == "__main__":
    raise SystemExit(_main(sys.argv[1:]))
