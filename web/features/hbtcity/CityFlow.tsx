import { useEffect, useId, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

export type CityEdge = { source: string; target: string; kind: 'link' | 'import' | 'derived' | 'concept'; evidence: string; line: number };
export type CityGraph = { focus: string; revision: string; edges: CityEdge[]; partial: boolean; sourceSkipped: boolean };
const legend = {
  link: { text: 'ลิงก์เอกสาร', color: '#65bef5', dash: '5 5' },
  import: { text: 'การนำเข้าโค้ด', color: '#5ddeae', dash: '' },
  concept: { text: 'คอนเซปต์', color: '#c8a5ff', dash: '8 4' },
  derived: { text: 'ที่มาของเอกสาร', color: '#f3ba70', dash: '2 4' },
};
const WIDTH = 164;
const HEIGHT = 50;
const MIN = .06;
const MAX = 2.7;
const center = (a: Point, b: Point) => ({ x: (a.x+b.x)/2, y: (a.y+b.y)/2 });
const distance = (a: Point, b: Point) => Math.max(1, Math.hypot(a.x-b.x,a.y-b.y));
const baseName = (p: string) => p.split('/').at(-1) || p;
const shorten = (s: string, n: number) => Array.from(s).length > n ? Array.from(s).slice(0,n-1).join('')+'…' : s;
type Point = {x: number; y: number};
type Pose = Point & {zoom: number};
const home: Pose = {x:0,y:0,zoom:1};
function rescale(p:Pose, z:number, from:Point={x:0,y:0}, to:Point=from):Pose {
  const zoom=Math.max(MIN,Math.min(MAX,z)), ratio=zoom/p.zoom;
  return {zoom, x:to.x-(from.x-p.x)*ratio, y:to.y-(from.y-p.y)*ratio};
}
const keyOf = (edge: CityEdge) => JSON.stringify([edge.source,edge.target,edge.kind]);

export default function CityFlow({data,onSelect,onOpen,onRemoveConcept}: {data:CityGraph;onSelect:(path:string)=>void;onOpen:(path:string)=>void;onRemoveConcept?:(edge:CityEdge)=>void}) {
  const prefix=useId();
  const canvas=useRef<SVGSVGElement>(null);
  const [size,setSize]=useState({width:350,height:370});
  const [pose,setPose]=useState<Pose>(home);
  const [shown,setShown]=useState({link:true,import:true,derived:true,concept:true});
  const [highlight,setHighlight]=useState<string>();
  const [selectedEdge,setSelectedEdge]=useState<CityEdge>();
  const points=useRef(new Map<number,Point>());
  const moved=useRef(false);
  const start=useRef<Point | null>(null);
  useEffect(()=>{
    const node=canvas.current;
    if(!node) return;
    const resize=()=>setSize({width:node.clientWidth||350,height:node.clientHeight||370});
    resize();
    const ro=new ResizeObserver(resize);
    ro.observe(node);
    return ()=>ro.disconnect();
  },[]);
  useEffect(()=>{setPose(home);setHighlight(undefined);setSelectedEdge(undefined);},[data.focus,data.revision]);

  const edges=data.edges.filter(e=>shown[e.kind]);
  const incoming=[...new Set(edges.filter(e=>e.target===data.focus).map(e=>e.source))];
  const outgoing=[...new Set(edges.filter(e=>e.source===data.focus).map(e=>e.target))];
  const mobile=size.width<590;
  const fit = mobile ? .82 : .9;
  const pos=new Map<string,Point>([[data.focus,{x:0,y:0}]]);
  const assign=(paths:string[], sign:number)=>paths.forEach((p,i)=>{
    if(pos.has(p)) return;
    const slot=Math.floor(i/2), side=i%2===0 ? -1 : 1;
    const col=(paths.length===1 ? 0 : side) * 96;
    pos.set(p,mobile?{x:col,y:sign*(114+slot*76)}:{x:sign*242,y:(i-(paths.length-1)/2)*68});
  });
  assign(incoming,-1); assign(outgoing,1);
  const local=(e: ReactPointerEvent<SVGSVGElement>)=>{
    const rect=e.currentTarget.getBoundingClientRect();
    return {x:e.clientX-rect.left-size.width/2,y:e.clientY-rect.top-size.height/2};
  };
  const down=(e:ReactPointerEvent<SVGSVGElement>)=>{
    if(e.pointerType==='mouse'&&e.button!==0) return;
    const p=local(e);
    if(!points.current.size){moved.current=false;start.current=p;}
    points.current.set(e.pointerId,p);
    if(points.current.size>1){moved.current=true;e.currentTarget.setPointerCapture(e.pointerId);}
  };
  const move=(e:ReactPointerEvent<SVGSVGElement>)=>{
    const active=points.current, prev=active.get(e.pointerId);
    if(!prev) return;
    const next=local(e);
    if(!moved.current&&start.current&&distance(start.current,next)<5) return;
    if(!moved.current){moved.current=true;e.currentTarget.setPointerCapture(e.pointerId);}
    const other=[...active].find(([id])=>id!==e.pointerId)?.[1];
    active.set(e.pointerId,next);
    if(other) setPose(p=>rescale(p,p.zoom*distance(next,other)/distance(prev,other),center(prev,other),center(next,other)));
    else setPose(p=>({...p,x:p.x+next.x-prev.x,y:p.y+next.y-prev.y}));
  };
  const end=(e: ReactPointerEvent<SVGSVGElement>)=>{ points.current.delete(e.pointerId); };
  const select=(path:string)=>{ if (!moved.current && path!==data.focus) onSelect(path); };
  const selectEdge=(e:CityEdge)=>{
    setHighlight(keyOf(e));setSelectedEdge(e);
    const other=e.source===data.focus?e.target:e.source, at=pos.get(other);
    if(at){const z=pose.zoom*fit;setPose(p=>({...p,x:-at.x*z/2,y:-at.y*z/2}));}
  };
  const wire=(a:Point,b:Point,i:number)=>{
    if(mobile){
      const dir=b.y>=a.y?1:-1, offset=((i%7)-3)*6, x=a.x+offset, bx=b.x+offset;
      const y=a.y+dir*(HEIGHT/2), by=b.y-dir*(HEIGHT/2+5), bend=(y+by)/2+offset;
      return {start:{x,y},end:{x:bx,y:by},d:'M'+x+','+y+' V'+bend+' H'+bx+' V'+by};
    }
    const dir=b.x>=a.x?1:-1, offset=((i%7)-3)*4;
    const x=a.x+dir*(WIDTH/2), bx=b.x-dir*(WIDTH/2+5), y=a.y+offset, by=b.y+offset, bend=(x+bx)/2+offset;
    return {start:{x,y},end:{x:bx,y:by},d:'M'+x+','+y+' H'+bend+' V'+by+' H'+bx};
  };
  const style='rounded-md border border-slate-500 px-2 py-1 text-slate-100 disabled:opacity-40';
  return <section className="overflow-hidden rounded-xl border border-slate-600 bg-[#09131d] text-slate-100" aria-label="แผนภาพโฟลว HBTCity">
    <div className="space-y-2 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <strong>แผนภาพโฟลว</strong>
        <button type="button" className={style} aria-label="ซูมออก" disabled={pose.zoom<=MIN} onClick={()=>setPose(p=>rescale(p,p.zoom/1.25))}>−</button>
        <span role="status">{Math.round(pose.zoom*100)}%</span>
        <button type="button" className={style} aria-label="ซูมเข้า" disabled={pose.zoom>=MAX} onClick={()=>setPose(p=>rescale(p,p.zoom*1.25))}>+</button>
        <button type="button" className={style} onClick={()=>setPose(home)}>กลับกลาง</button>
        <button type="button" className={style} onClick={()=>{
          const all=[...pos.values()], loX=Math.min(...all.map(p=>p.x))-WIDTH/2, hiX=Math.max(...all.map(p=>p.x))+WIDTH/2;
          const loY=Math.min(...all.map(p=>p.y))-HEIGHT/2, hiY=Math.max(...all.map(p=>p.y))+HEIGHT/2;
          const zoom=Math.max(MIN,Math.min(1,(size.width-18)/(hiX-loX)/fit,(size.height-18)/(hiY-loY)/fit));
          setPose({zoom,x:-((hiX+loX)/2)*zoom*fit,y:-((hiY+loY)/2)*zoom*fit});
        }}>พอดีจอ</button>
      </div>
      <p className="break-all text-sm">{data.focus}</p>
      <div className="flex flex-wrap gap-2 text-xs" aria-label="ชนิดเส้น">
        {(Object.keys(legend) as Array<CityEdge['kind']>).map(kind=><label key={kind} className="flex items-center gap-1">
          <input type="checkbox" checked={shown[kind]} onChange={e=>{setShown({...shown,[kind]:e.target.checked});setSelectedEdge(undefined);setHighlight(undefined);}} />
          <span style={{color:legend[kind].color}}>{legend[kind].text}</span></label>)}
      </div>
      <p className="text-xs text-slate-300">ลากแผนที่ กาง/จีบสองนิ้วเพื่อซูม หรือใช้ +/− · แตะกล่องเพื่อเดินตามเส้น</p>
    </div>
    <svg ref={canvas} className="block h-[370px] w-full border-y border-slate-700 bg-[#0b1621]" style={{touchAction:'none'}}
      aria-label="ผังไฟล์และลูกศร" onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}>
      <defs>
        <pattern id={prefix+'-grid'} width="22" height="22" patternUnits="userSpaceOnUse"><path d="M 22 0 L 0 0 0 22" fill="none" stroke="#294052" strokeWidth=".7"/></pattern>
        {(Object.keys(legend) as Array<CityEdge['kind']>).map(kind=><marker key={kind} id={prefix+'-'+kind} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill={legend[kind].color}/></marker>)}
      </defs>
      <rect width="100%" height="100%" fill={'url(#'+prefix+'-grid)'} />
      <g transform={'translate('+(size.width/2+pose.x)+' '+(size.height/2+pose.y)+') scale('+pose.zoom*fit+')'}>
        {edges.map((e,i)=>{
          const w=wire(pos.get(e.source)!,pos.get(e.target)!,i), color=legend[e.kind].color;
          const selected=highlight===keyOf(e);
          return <g key={keyOf(e)} opacity={highlight&&!selected?0.32:1}>
            <path d={w.d} fill="none" stroke={color} strokeWidth={selected?4:2} strokeDasharray={legend[e.kind].dash} markerEnd={'url(#'+prefix+'-'+e.kind+')'}/>
            <circle cx={w.start.x} cy={w.start.y} r="3" fill={color} />
          </g>;
        })}
        {[...pos].map(([path,at])=>{
          const focus=path===data.focus, localFolder=path.split('/').slice(0,-1).join('/');
          return <g key={path} transform={'translate('+(at.x-WIDTH/2)+' '+(at.y-HEIGHT/2)+')'} role={focus?undefined:'button'}
            tabIndex={focus?undefined:0} aria-label={focus?undefined:'ตามโฟลวไปที่ '+path} style={{cursor:focus?'default':'pointer'}}
            onClick={()=>select(path)} onKeyDown={e=>{if(!focus&&['Enter',' '].includes(e.key)){e.preventDefault();onSelect(path);}}}>
            <title>{path}</title><rect width={WIDTH} height={HEIGHT} rx="7" fill={focus?'#252b29':'#102234'} stroke={focus?'#f3ba70':'#5886a0'} strokeWidth={focus?2:1.4}/>
            <text x="9" y="20" fontSize="13" fontWeight={focus?700:500} fill="#edf7ff">{shorten(baseName(path),21)}</text>
            <text x="9" y="37" fontSize="10" fill={focus?'#f3ba70':'#9fc0d1'}>{focus?'ไฟล์ที่เลือก':shorten(localFolder||'Root',26)}</text>
          </g>;
        })}
      </g>
    </svg>
    <div className="space-y-2 p-2 text-sm">
      <button type="button" className={style} onClick={()=>onOpen(data.focus)}>เปิดไฟล์ที่เลือก</button>
      {data.sourceSkipped&&<p>ไฟล์นี้ไม่ได้วิเคราะห์โดยตรง อาจยังเจอเส้นจากไฟล์อื่นที่อ้างถึง</p>}
      {data.partial&&<p>แสดงบางส่วนเพื่อให้มือถือทำงานได้ลื่น ไม่ใช่รายการความสัมพันธ์ทั้งหมด</p>}
      {!data.edges.length&&<p>ไม่พบความสัมพันธ์ที่ยืนยันได้ในขอบเขตนี้</p>}
      {data.edges.length>0&&!edges.length&&<p>ชนิดเส้นที่เลือกไม่มีผลลัพธ์</p>}
      {selectedEdge && edges.includes(selectedEdge) && <p className="break-all" role="status">
        {selectedEdge.kind === 'concept' ? <>
          {selectedEdge.evidence || 'เส้นคอนเซปต์'}{' '}
          <button type="button" className={style} onClick={() => onRemoveConcept?.(selectedEdge)}>ลบเส้น</button>
        </> : <>หลักฐาน {selectedEdge.evidence}:{selectedEdge.line} · {legend[selectedEdge.kind].text}</>}
      </p>}
      <ul className="max-h-44 space-y-1 overflow-auto" aria-label="รายการหลักฐาน">
        {edges.map(e=><li key={keyOf(e)}><button type="button" className={style+' w-full break-all text-left'} onClick={()=>selectEdge(e)}>
          <span style={{color:legend[e.kind].color}}>{baseName(e.source)} → {baseName(e.target)}</span> · {legend[e.kind].text} · {e.kind === 'concept' ? e.evidence : 'บรรทัด ' + e.line}
        </button></li>)}
      </ul>
      <p className="text-xs text-slate-300">เส้นอ้างอิงแสดงความสัมพันธ์จากไฟล์ เส้นคอนเซปต์แสดงแบบที่กำลังออกแบบ</p>
    </div>
  </section>;
}
