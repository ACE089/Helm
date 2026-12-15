import { memo, useEffect, useMemo, useRef, useState } from "react";
import { bridge, type MergeConflict, type MergeResolution, type RepoSummary } from "../bridge";
import { useApp } from "../app-store";
import {
  blockPrompt, choiceText, conflicts, editsFor, mergeError, mergeText, parseAdvice, parseMerge,
  type Advice, type Edit, type Part,
} from "../git/merge";
import {
  IconAlertTriangle, IconArrowDown, IconArrowLeft, IconArrowRight, IconArrowUp,
  IconCheck, IconRefresh, IconSparkles, IconUndo,
} from "./Icons";
import { highlightCodeLines, highlightContainerClass } from "./syntax-highlight";

interface Props {
  cwd: string;
  tabId: string;
  repo: RepoSummary;
  path: string;
  open: (path: string) => void;
  close: () => void;
  ask: (paths: string[]) => void;
  refresh: () => Promise<void>;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}

// Drafts survive workbench unmounts. Never silently apply a draft to a different version.
interface Draft {
  version: string;
  edits: Edit[];
}
const drafts = new Map<string, Draft>();
const draftKey = (repo: string, path: string) => repo + "\0" + path;
// Only offer a copy after an external resolution. Never write over its result.
export function RecoveredMergeDrafts({ repos }: { repos: RepoSummary[] }) {
  const [, redraw] = useState(0);
  if (!drafts.size) return null;
  const recovered = [];
  for (const [key, draft] of drafts) {
    const [root, path] = key.split("\0");
    const repo = repos.find(r => r.absPath === root);
    if (!repo || repo.error || conflicts(repo).some(f => f.path === path)) continue;
    recovered.push(<details key={key} className="merge-ui mx-3 my-1 min-h-0 overflow-auto text-ui-sm">
      <summary className="cursor-pointer truncate text-muted">{repo.name} / {path} 已在外部处理，查看保留的手动草稿</summary>
      <pre className="my-2 max-h-48 overflow-auto select-text whitespace-pre-wrap">
        {draft.edits.map(e => e.text).join("")}
      </pre>
      <button onClick={() => { drafts.delete(key); redraw(n => n + 1); }}>移除草稿</button>
    </details>);
  }
  return <>{recovered}</>;
}

export function MergeEditor(props: Props) {
  const { repo, path, open, close, busy, ask } = props;
  const pending = conflicts(repo);
  const [initial] = useState(() => pending.map(f => f.path));
  const paths = [...new Set([...initial, ...pending.map(f => f.path)])];
  const current = pending.find(f => f.path === path);
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<{ path: string; data?: MergeConflict; error?: string }>();
  useEffect(() => {
    let active = true;
    if (!current) return;
    bridge.gitMerge(props.cwd, repo.relPath, {kind:"read", path}).then(data => {
      if (active && data) setLoaded(previous =>
        previous?.path === path && previous.data?.version === data.version ? previous : { path, data });
    }).catch(e => { if (active) setLoaded({path, error:mergeError(e)}); });
    return () => { active = false; };
  }, [props.cwd, repo.relPath, path, current?.worktreeHash, !!current, repo.indexStamp, reload]);

  const selected = loaded?.path === path ? loaded : null;
  return <div className="merge-shell">
    <header className="merge-row" data-tauri-drag-region>
      <button disabled={busy} onClick={close}><IconArrowLeft/>返回改动</button>
      <span className="text-muted">{repo.name} /</span>
      <select className="min-w-0 truncate" aria-label="冲突文件" value={path} disabled={busy}
        onChange={e => open(e.target.value)}>
        {pending.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
        {!current && <option>{path}</option>}
      </select>
      <span className="flex-1" data-tauri-drag-region />
      <button title="重新读取文件" disabled={busy} onClick={() => { setReload(x=>x+1); void props.refresh(); }}><IconRefresh/></button>
      {current && <button className="merge-secondary" disabled={busy} onClick={() => ask([path])}>
        <IconSparkles/> AI 解决此文件
      </button>}
    </header>
    <div className="merge-body">
      <aside>
        <div className="merge-row px-2 py-3">
          <strong>冲突文件</strong>
          <span className="ml-auto text-muted">{paths.length-pending.length} / {paths.length} 已解决</span>
        </div>
        <div className="mx-2 mb-4 h-1 rounded bg-active">
          <div className="h-full rounded bg-ok" style={{width: `${100*(1-pending.length/paths.length)}%`}}/>
        </div>
        {paths.map(p => {
          const done = !pending.some(f => f.path === p);
          return <button key={p} title={p} disabled={busy || done}
            aria-current={p===path} onClick={() => open(p)}>
            {done ? <IconCheck className="text-ok"/> : <IconAlertTriangle size={14} className="text-warn"/>}
            <span className="min-w-0">
              <span className="block truncate font-medium">{p.split("/").at(-1)}</span>
              <span className="block truncate text-subtle">{p.slice(0,p.lastIndexOf("/")+1)}</span>
            </span>
          </button>;
        })}
      </aside>
      {!current ? <div className="m-auto text-muted">此文件已在外部处理。<button onClick={close}>返回改动</button></div>
        : selected?.data ? <Document key={path} {...props} file={selected.data}/>
        : <div className="m-auto p-4 text-muted">{selected?.error || "正在读取冲突版本…"}</div>}
    </div>
  </div>;
}

function asLines(text: string) {
  return text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
}
const Code = memo(function Code({ path, text, start }: { path: string; text: string; start: number }) {
  const lines = asLines(text);
  const highlighted = highlightCodeLines(lines, { filePath: path });
  return <div className={highlightContainerClass({filePath:path})}>
    {lines.map((line,i) => <div className="merge-line" key={i}>
      <span className="merge-num">{start+i}</span>
      {highlighted?.[i] !== undefined ? <span dangerouslySetInnerHTML={{__html: highlighted[i]}}/> : <span>{line}</span>}
    </div>)}
  </div>;
});

function Input({ text, update, start, path, index, placeholder }: {
  text: string; update: (value: string) => void; start: number; path: string; index: number; placeholder?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (el && editing) {
      el.style.height = "0";
      el.style.height = el.scrollHeight + "px";
    }
  }, [text,editing]);
  const lines = asLines(text);
  return editing ? <div className="merge-line">
    <span className="merge-num">{lines.map((_,i)=>i+start).join("\n")}</span>
    <textarea autoFocus aria-label={`编辑合并结果 ${index+1}`} ref={ref} spellCheck={false}
      onBlur={() => setEditing(false)} value={text} onChange={e=>update(e.target.value)}/>
  </div> : <div className="merge-input" role="button" tabIndex={0} title="点击编辑合并结果"
    onClick={()=>setEditing(true)} onKeyDown={e=>{ if (e.key==="Enter") setEditing(true); }}>
    {text ? <Code {...{path,text,start}}/> : <span className="pl-10 text-subtle">{placeholder || "空内容"}</span>}
  </div>;
}

const labels = { ours:"已采用左侧", theirs:"已采用右侧", both:"已保留双方", manual:"手动编辑", ai:"已应用建议" };

function Document(props: Props & {file: MergeConflict}) {
  const { file, repo, path, cwd, tabId, close, open, refresh, busy, setBusy } = props;
  const key = draftKey(repo.absPath,path);
  const parts = useMemo(()=>parseMerge(file), [file]);
  const blocks = parts.flatMap((p,i)=>p.conflict ? [i] : []);
  const [saved,setSaved] = useState(() => drafts.get(key));
  const stale = !!saved && saved.version !== file.version;
  const edits = saved && !stale ? saved.edits : editsFor(parts);
  const remaining = blocks.filter(i => !edits[i].choice);
  const [focus,setFocus] = useState(remaining[0] ?? blocks[0]);
  const [error,setError] = useState("");
  const [advice,setAdvice] = useState<(Advice & { index:number }) | null>(null);
  const [thinking,setThinking] = useState<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  const past = useRef<Edit[][]>([]);
  const future = useRef<Edit[][]>([]);
  const area = useRef<HTMLDivElement>(null);
  const next = conflicts(repo).find(f=>f.path!==path);
  const eol = file.working?.includes("\r\n") ? "\r\n" : "\n";
  const ours = repo.mergeHead ? "本地" : "当前";
  const theirs = repo.mergeHead ? "远端" : "传入";
  const special = file.binary || !file.hasOurs || !file.hasTheirs;
  const nav = (step: number) => {
    const index = blocks.indexOf(focus) + step;
    if (index >= 0 && index < blocks.length) jump(blocks[index]);
    else {
      const files = conflicts(repo);
      const pos = files.findIndex(f => f.path === path);
      if (files.length > 1) open(files[(pos + step + files.length) % files.length].path);
      else jump(step > 0 ? blocks[0] : blocks[blocks.length - 1]);
    }
  };

  function jump(i: number) {
    setFocus(i);
    requestAnimationFrame(()=> area.current?.querySelector(`[data-block="${i}"]`)?.scrollIntoView({block:"center"}));
  }
  useEffect(()=>{
    past.current=[]; future.current=[];
    setAdvice(null); setThinking(null);
    jump(remaining[0] ?? blocks[0]);
    return ()=>controller.current?.abort();
  },[file.version]);

  function record(changes: Edit[]) {
    controller.current?.abort();
    setThinking(null);
    const draft = {version:file.version, edits:changes};
    drafts.set(key,draft);
    setSaved(draft);
    setError("");
    setAdvice(null);
  }
  function edit(i:number, value: Edit) {
    past.current = [...past.current.slice(-49),edits];
    future.current = [];
    record(edits.map((e,j)=>j===i ? value : e));
    if (parts[i].conflict) setFocus(i);
  }
  function undo(redo=false) {
    const prev = (redo ? future : past).current.pop();
    if (!prev) return;
    (redo ? past : future).current.push(edits);
    record(prev);
  }
  function manual(i:number,text:string) {
    edit(i,{text:text.replace(/\r?\n/g,eol),choice:"manual"});
  }
  async function analyse(i:number) {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setFocus(i); setThinking(i); setError(""); setAdvice(null);
    try {
      const raw = await useApp.getState().generateCommitMessage({
        cwd, tabId, prompt:blockPrompt(path,parts,i), purpose:"merge", signal:abort.signal,
      });
      if (!abort.signal.aborted) {
        setAdvice({...parseAdvice(raw),index:i});
        jump(i);
      }
    } catch (e) {
      if (!abort.signal.aborted) setError(mergeError(e));
    } finally {
      if (!abort.signal.aborted) setThinking(null);
    }
  }
  async function save(result: MergeResolution) {
    if (busy || stale) return;
    setBusy(true); setError("");
    try {
      await bridge.gitMerge(cwd,repo.relPath,{kind:"resolve",path,version:file.version,result});
      drafts.delete(key);
      if (next) open(next.path);
      else {
        setBusy(false);
        close();
        useApp.getState().showToast(repo.mergeHead ? "冲突已解决，等待确认合并" : "冲突已解决，文件已暂存", "info");
      }
    } catch(e) {
      setError(mergeError(e));
    } finally {
      setBusy(false);
      await refresh();
    }
  }
  const [selection,setSelection] = useState<{ version:string; side:"ours"|"theirs" }>();
  const side = selection?.version === file.version ? selection.side : undefined;
  const position = Math.max(0,blocks.indexOf(focus));
  const nums = [1,1,1];
  const renderPart = (p:Part,i:number) => {
    const current = edits[i];
    const addresses = nums.slice();
    [p.ours,current.text,p.theirs].forEach((t,j)=>{ nums[j]+=asLines(t).length; });
    const action = (choice:"ours"|"theirs"|"both") => edit(i,{choice,text:choiceText(p,choice)});
    const cls = p.conflict ? " conflict"+(current.choice?" chosen":"")+(focus===i?" focused":""):"";
    return <div key={i} className={"merge-grid"+cls} data-block={p.conflict?i:undefined}
      onClick={()=>{ if(p.conflict)setFocus(i); }}>
      <div>
        {p.conflict && <div className="merge-row justify-end">
          <button onClick={()=>action("ours")}>采用{ours} <IconArrowRight size={14}/></button>
        </div>}
        <Code path={path} text={p.ours} start={addresses[0]}/>
      </div>
      <div>
        {p.conflict && <div className="merge-row">
          <span className="mr-auto truncate">{current.choice ? labels[current.choice] : "待解决"}</span>
          {current.choice
            ? <button onClick={()=>edit(i,{text:p.initial})}>重选</button>
            : <button onClick={()=>action("both")}>保留双方</button>}
          <button title="使用 Claude 分析这一处冲突" className="merge-secondary" disabled={thinking!==null}
            onClick={()=>void analyse(i)}><IconSparkles size={13}/>{thinking===i?"分析中…":"AI 分析"}</button>
        </div>}
        <Input text={current.text} update={text=>manual(i,text)} index={i} path={path} start={addresses[1]}
          placeholder={p.conflict&&!current.choice ? "选择一侧或点击编辑" : undefined}/>
        {p.conflict && !current.choice && !!p.initial &&
          <button onClick={()=>manual(i,current.text)}>保留工作区内容</button>}
      </div>
      <div>
        {p.conflict && <div className="merge-row">
          <button onClick={()=>action("theirs")}><IconArrowLeft size={14}/> 采用{theirs}</button>
        </div>}
        <Code path={path} text={p.theirs} start={addresses[2]}/>
      </div>
    </div>;
  };
  return <div className="merge-doc" aria-busy={busy}>
    <div className="merge-grid merge-labels">
      <div><b className="text-blue">{ours}版本</b><span>{repo.branch}</span></div>
      <div><b>合并结果</b>
        {!special && <div className="merge-row">
          <button disabled={!past.current.length} title="撤销" onClick={()=>undo()}><IconUndo size={13}/></button>
          <button disabled={!future.current.length} title="重做" onClick={()=>undo(true)}><IconUndo size={13} className="-scale-x-100"/></button>
          <button title="上一处冲突" disabled={busy} onClick={()=>nav(-1)}><IconArrowUp size={13}/></button>
          <span>{position+1} / {blocks.length}</span>
          <button title="下一处冲突" disabled={busy} onClick={()=>nav(1)}><IconArrowDown size={13}/></button>
        </div>}
      </div>
      <div><b className="text-ok">{theirs}版本</b><span>{repo.mergeHead?.slice(0,10) ?? "Stage 3"}</span></div>
    </div>
    {stale && saved ? <div className="m-5 min-h-0 flex-1 overflow-auto">
      <h3 className="text-warn">文件已被外部修改，无法覆盖。请先复制需要保留的草稿。</h3>
      <pre className="my-4 select-text whitespace-pre-wrap">{saved.edits.map(e=>e.text).join("")}</pre>
      <button className="merge-secondary" onClick={()=>{drafts.delete(key);setSaved(undefined);}}>放弃草稿，加载最新版本</button>
    </div> : special ? <div className="m-auto max-w-lg space-y-5 p-5">
      <h2>{!file.hasOurs || !file.hasTheirs ? "一侧已删除此文件，请选择最终版本" : "二进制、大文件或非 UTF-8 文件，请选择完整版本"}</h2>
      {(["ours","theirs"] as const).map(k=>{
        const name=k==="ours"?ours:theirs;
        const exists=k==="ours"?file.hasOurs:file.hasTheirs;
        return <div key={k}><button className={side===k?"merge-primary":"merge-secondary"} onClick={()=>setSelection({version:file.version,side:k})}>
          {exists?`保留${name}版本`:`按${name}版本删除文件`}</button>
          {exists && !file.binary && <pre className="max-h-36 overflow-auto p-2">{file[k]}</pre>}</div>;
      })}
    </div> : <div className="merge-scroll" ref={area}>{parts.map(renderPart)}</div>}
    {advice && !stale && <div className="merge-advice">
      <div className="merge-row">
        <IconSparkles className="text-blue"/><strong>AI 合并建议 · 第 {blocks.indexOf(advice.index)+1} 处</strong>
        <button className="ml-auto" onClick={()=>setAdvice(null)}>忽略</button>
        <button className="merge-primary" onClick={()=>{
          const i=advice.index;
          const text=advice.text.replace(/\r?\n/g,eol);
          edit(i,{choice:"ai",text});
          jump(i);
        }}>应用建议</button>
      </div>
      <p className="my-2">{advice.reason}</p>
      <pre className="select-text whitespace-pre-wrap">{advice.text || "删除此冲突块"}</pre>
    </div>}
    {error && <p className="max-h-28 overflow-auto break-all px-4 py-2 text-danger select-text" role="alert">{error}</p>}
    <footer className="merge-row">
      {!special && !stale && (remaining.length
        ? <span className="text-warn">剩余 {remaining.length} 处冲突</span>
        : <span className="text-ok">已处理，待暂存</span>)}
      <button className="ml-auto" disabled={busy} onClick={close}>稍后处理</button>
      <button className="merge-primary" disabled={busy || stale || (special ? !side : !!remaining.length)}
        onClick={()=>void save(special && side?{kind:side}:{kind:"text",text:mergeText(parts, edits, eol)})}>
        {busy?"正在暂存…":next?"应用并下一个":"应用并返回改动"}
      </button>
    </footer>
  </div>;
}
