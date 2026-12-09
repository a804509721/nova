#!/usr/bin/env python3
"""Nova 每日公众号贴：选题(按方向配比) → WS 下发 → 质检 → 推草稿箱 → 记日志。

由定时任务每天调一次。所有路径/凭据/阈值都固化在这里，不依赖对话上下文。
方向：code(源码踩坑) / model(模型动态) / news(科技要闻) / wb(WorkBuddy 实战)。
"""
import json, os, re, sys, time, glob, subprocess, datetime
import urllib.request

ROOT = "/home/ubuntu/nova"
DATA = os.path.join(ROOT, "data/daily-post")
CFG = os.path.join(DATA, "topics.json")
OUT = os.path.join(ROOT, "workspace", "post-daily.md")
WX_ENV = os.path.join(ROOT, "data/kernel-home/.config/nova/wechat.env")
LOG = os.path.join(DATA, "log.jsonl")
WX_SCRIPT = os.path.join(ROOT, "tools/wechat/wx_draft.py")
FIG_SCRIPT = os.path.join(ROOT, "tools/wechat/auto_figs.py")  # 从正文结构生成配图
JS = os.path.join(DATA, "run.js")          # WS 下发脚本，本脚本生成
MAX_WAIT = 25 * 60                          # 等 nova 写完的上限
CHECK = os.path.join(DATA, "check.py")
NODE = "/usr/bin/node"                      # cron 的 PATH 比 SSH 窄，写死绝对路径
NOTIFY = os.path.join(ROOT, "scripts/weixin-notify.js")  # 现成的微信通知器
# 一周 7 天的方向节奏：wb2 code2 model2 news1，与 topics.json 的 perWeek 对齐
KIND_CYCLE = ["wb", "code", "model", "news", "code", "wb", "model"]

def log(ev, **kw):
    rec = {"at": datetime.datetime.now().isoformat(timespec="seconds"), "ev": ev, **kw}
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(json.dumps(rec, ensure_ascii=False), flush=True)

def notify(text):
    """发微信通知。通知失败只记日志，绝不拖垮主流程。"""
    try:
        r = subprocess.run([NODE, NOTIFY, text], capture_output=True, text=True, timeout=30)
        if r.returncode == 0:
            log("NOTIFIED", msg=text[:90])
        else:
            log("NOTIFY_FAIL", rc=r.returncode, err=(r.stderr or r.stdout)[-160:])
    except Exception as e:
        log("NOTIFY_FAIL", err=str(e)[:160])

def last_pushed_title():
    """从日志取最后一篇成功进草稿箱的标题，供成功通知引用。"""
    try:
        for line in reversed(open(LOG, encoding="utf-8").read().splitlines()):
            d = json.loads(line)
            if d.get("ev") == "PUSHED":
                return d.get("title", "")
    except Exception:
        pass
    return ""

def pick_topic(topics, used, existing_titles, day):
    """按 KIND_CYCLE 的方向节奏选题；组内未用优先、按周轮换；某方向用尽则回退全局。"""
    groups = {}
    for t in topics:
        groups.setdefault(t.get("kind", "code"), []).append(t)
    def avail(kind):
        return [t for t in groups.get(kind, [])
                if t["id"] not in used and t["title"] not in existing_titles]
    want = KIND_CYCLE[day % len(KIND_CYCLE)]
    week = day // 7
    pool = avail(want)
    if pool:
        return pool[week % len(pool)], want
    # 该方向用尽 → 全局未用池（按日期偏移）
    allavail = [t for t in topics
                if t["id"] not in used and t["title"] not in existing_titles]
    if allavail:
        return allavail[day % len(allavail)], allavail[day % len(allavail)].get("kind", "code")
    return None, want

def build_prompt(topic, kind):
    """按方向生成不同的写作指令。外部题材强制联网取真实素材 + 列来源日期。"""
    head = f"请写一篇微信公众号文章，保存到 {OUT}。\n\n"
    tone = """【第一步：定调性】模仿我的一篇旧稿 /home/ubuntu/nova/workspace/post-crash.md 的路子（先读一遍）：
- 第一人称「我」，开头先讲动机和一句提纲挈领的结论，不铺垫客套；
- 分 3 个小节，每节讲一个真实的点 + 我当时怎么想错 + 怎么核实/怎么修 + 一句加粗结论；
- 每节的结论必须单独占一整行，写成 **一句话**（形如 **教训：xxx。**），配图程序会抓它生成金句卡；
- 有明确的取舍结论，结尾讲验收标准 + 一个留给用户讨论的开放问题；
- 全文 1800~2400 个汉字，段落短、口语化、像人写的，不要写成产品宣传稿或新闻通稿。
"""
    if kind == "code":
        material = f"""【第二步：取真实素材】主题：{topic['title']}
角度：{topic['angle']}
素材必须亲自读真实源码，不许编造：{ROOT}/{topic['file']}
（可顺带读同目录相关文件、data/ 下的真实记录作佐证）
代码片段直接摘源码关键函数，保留真实变量名、常量、行号，标注来源。
文中所有数字、常量、文件名都要能在源码里查到。
"""
    else:
        source = topic.get("source", "")
        source2 = topic.get("source2", "")
        query = topic.get("query", topic["title"])
        src_lines = f"- 必抓入口：{source}\n"
        if source2:
            src_lines += f"- 备用入口：{source2}\n"
        src_lines += "- 注意：入口是 RSS 列表（XML），用 web_fetch 抓时指定 format=html 才能拿到完整条目（含 <title> 和 <link>）；text 模式会丢标题。\n"
        src_lines += "- 从列表最新条目里挑与主题最相关的 2~3 条，再逐条 web_fetch 抓原文链接拿正文（这次用 format=markdown）。\n"
        src_lines += f"- 列表里没有合适条目就换备用入口；备用也没有就用联网搜索搜「{query}」，再打开具体文章抓正文。\n"
        material = f"""【第二步：联网取真实素材（必做，不许凭记忆写）】主题：{topic['title']}
角度：{topic['angle']}
{src_lines}
- 必须真的调用工具抓取页面内容；「最新」信息一律以抓到的页面为准，不许凭训练记忆编造。
- 主入口抓不到就换备用入口或搜索词；全失败就如实写明「本期数据未核实」，绝不编造具体数字、版本号、发布日期。
- 文中每个关键数字、版本号、日期都要能追溯到抓到的页面。

【第三步：来源与日期（硬要求）】
- 文末必须有「## 信息来源」小节，逐条列出：标题 + 完整 URL + 抓取日期（YYYY-MM-DD），至少 1 条；
- 正文里提到的每个具体数字/版本/日期，都要能在来源小节里找到出处；
- 不确定的数字写成「约」「据官方文档」，或直接不写。
"""
    safety = """
【安全红线】绝不要出现任何密钥、token、真实 IP、手机号、邮箱、路径里的用户隐私；代码样例含敏感串要脱敏成占位符。

【落盘】把成稿写到 """ + OUT + """，确认非空后回复「写完了 + 字数」。不要把全文贴回来。

这是给我公众号用的稿子，写好一点。开始吧。"""
    return head + tone + material + safety

def main():
    cfg = json.load(open(CFG, encoding="utf-8"))
    topics = cfg["topics"]
    used = set(cfg.get("used", []))

    # 0) 先取草稿箱已有标题（微信 batchget 中文是 latin1 乱码，需修复编码）
    existing_titles = set()
    try:
        sys.path.insert(0, os.path.join(ROOT, "tools/wechat"))
        import wx_draft, requests
        appid, secret = wx_draft.load_env(WX_ENV)
        wx_tok = wx_draft.get_token(appid, secret)
        rr = requests.post("https://api.weixin.qq.com/cgi-bin/draft/batchget",
                           params={"access_token": wx_tok},
                           json={"offset": 0, "count": 30, "no_content": 1}, timeout=15).json()
        for it in rr.get("item", []):
            ni = (it.get("content", {}).get("news_item") or [{}])[0]
            raw = ni.get("title", "")
            try:
                raw = raw.encode("latin1").decode("utf-8")
            except (UnicodeEncodeError, UnicodeDecodeError):
                pass
            existing_titles.add(raw.strip())
        log("DRAFTS", count=len(existing_titles))
    except Exception as e:
        log("DRAFT_CHECK_ERR", msg=str(e)[:120])

    # 1) 选题：按方向节奏 + 未用优先 + 草稿箱查重
    day = datetime.date.today().toordinal()
    topic, kind = pick_topic(topics, used, existing_titles, day)
    if not topic:
        log("RESET", msg="所有选题已用尽，清 used 重新开始")
        used = set(); cfg["used"] = []
        topic, kind = pick_topic(topics, used, existing_titles, day)
    log("PICK", topic=topic["id"], kind=kind, title=topic["title"])

    # 2) 生成下发脚本（Node WS）
    prompt = build_prompt(topic, kind)
    js = r'''
const WebSocket = require('/home/ubuntu/nova/apps/shell/node_modules/ws');
const http = require('http');
const fs = require('fs');
const { execSync } = require('child_process');
const pid = execSync("systemctl show -p MainPID --value nova.service").toString().trim();
const env = fs.readFileSync(`/proc/${pid}/environ`,'utf8').split('\0');
const TOK = (env.find(x=>x.startsWith('NOVA_TOKEN='))||'').slice(11);
const OUT = process.argv[2], PROMPT = fs.readFileSync(process.argv[3],'utf8');
function api(method,path,body){return new Promise((res,rej)=>{
  const d=body?JSON.stringify(body):null;
  const req=http.request('http://127.0.0.1:53988'+path,{method,headers:{'x-nova-token':TOK,'content-type':'application/json',...(d?{'content-length':Buffer.byteLength(d)}:{})}},r=>{
    let s='';r.on('data',x=>s+=x);r.on('end',()=>{try{res(JSON.parse(s))}catch{res(s)}})});
  req.on('error',rej);if(d)req.write(d);req.end();});}
(async()=>{
  const conv=await api('POST','/api/conversations',{title:'每日技术贴·'+new Date().toISOString().slice(0,10)});
  const ws=new WebSocket('ws://127.0.0.1:53988/ws?token='+encodeURIComponent(TOK));
  let done=false;
  ws.on('open',()=>ws.send(JSON.stringify({type:'run',convId:conv.id,prompt:PROMPT})));
  ws.on('message',raw=>{let m;try{m=JSON.parse(raw.toString())}catch{return}
    if(m.type==='done'){console.log('DONE rc='+m.rc+' elapsed='+m.elapsed);done=true;}
    if(m.type==='error'){console.log('ERROR '+String(m.text||'').slice(0,150));done=true;}
    if(done){const sz=fs.existsSync(OUT)?fs.statSync(OUT).size:0;console.log('SIZE '+sz);setTimeout(()=>process.exit(m.type==='error'?1:0),400);}
  });
  ws.on('error',e=>{console.log('WSERR '+e.message);process.exit(2)});
})();
'''
    open(JS, "w", encoding="utf-8").write(js)
    pfile = os.path.join(DATA, "prompt.txt")
    open(pfile, "w", encoding="utf-8").write(prompt)

    if os.path.exists(OUT):
        os.remove(OUT)
    log("START", topic=topic["id"], kind=kind, title=topic["title"])

    # 3) 下发并等待
    t0 = time.time()
    p = subprocess.Popen([NODE, JS, OUT, pfile], stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT, text=True)
    line_ok = False
    while True:
        line = p.stdout.readline()
        if not line:
            break
        line = line.strip()
        if line.startswith("DONE") or line.startswith("ERROR") or line.startswith("WSERR"):
            log("NOVA", detail=line[:120])
            line_ok = line.startswith("DONE") and "rc=0" in line
        if time.time() - t0 > MAX_WAIT:
            p.kill(); log("TIMEOUT", msg="超过25分钟"); return 2
    rc = p.wait()
    if rc != 0 or not line_ok or not os.path.exists(OUT) or os.path.getsize(OUT) < 2000:
        log("FAIL_GEN", rc=rc, size=os.path.getsize(OUT) if os.path.exists(OUT) else 0)
        return 3
    log("GENERATED", size=os.path.getsize(OUT), sec=int(time.time() - t0))

    # 4) 质检（硬门槛，把 kind 传进去做定向校验）
    cp = subprocess.run([sys.executable, CHECK, OUT, kind], capture_output=True, text=True)
    report = cp.stdout + cp.stderr
    if "FAIL" in report:
        log("FAIL_CHECK", report=report[-500:]); return 4
    han = int(re.search(r"汉字:\s*(\d+)", report).group(1)) if re.search(r"汉字:\s*(\d+)", report) else 0
    if not (1600 <= han <= 2600):
        log("FAIL_LEN", han=han); return 4
    log("CHECK_OK", han=han)

    # 5) 配图：从正文结构生成信息图并插入 md（失败不阻断草稿，只记日志）
    try:
        fp = subprocess.run([sys.executable, FIG_SCRIPT, "--file", OUT,
                             "--kind", kind], capture_output=True, text=True, timeout=60)
        figs = [x for x in fp.stdout.splitlines() if x.endswith(".png")]
        log("FIGS", count=len(figs), err=(fp.stderr or "")[-160:] if fp.returncode else "")
    except Exception as e:
        log("FIGS_FAIL", err=str(e)[:160])

    # 6) 推草稿箱（查重已在选题阶段完成；按方向传主题色）
    digest = re.sub(r"\s+", " ", re.sub(r"^#{1,3} .*$", "", open(OUT, encoding="utf-8").read(), flags=re.M)).strip()[:118]
    cmd = [sys.executable, WX_SCRIPT, "-f", OUT, "--env", WX_ENV,
           "-t", topic["title"], "-d", digest, "-a", "老赵", "--kind", kind]
    push = subprocess.run(cmd, capture_output=True, text=True)
    if "已进草稿箱" not in push.stdout:
        log("FAIL_PUSH", out=push.stdout[-300:], err=push.stderr[-300:]); return 5
    media = re.search(r"media_id:\s*(\S+)", push.stdout)
    log("PUSHED", topic=topic["id"], kind=kind, title=topic["title"],
        media_id=media.group(1)[:24] if media else "")

    # 7) 标记已用
    cfg["used"].append(topic["id"])
    cfg["last_run"] = datetime.date.today().isoformat()
    json.dump(cfg, open(CFG, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    log("DONE", topic=topic["id"], kind=kind)
    return 0

if __name__ == "__main__":
    rc = main()
    if rc == 0:
        title = last_pushed_title()
        notify("今日文章已进草稿箱\n《%s》\n微信后台点发布即可。" % title)
    else:
        notify("今日文章生成失败（code=%s）\n今天没有新草稿进箱，详见云端 cron.log。" % rc)
    sys.exit(rc)
