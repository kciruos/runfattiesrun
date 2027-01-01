import crypto from "node:crypto";
const env=process.env;
async function db(...cmd){
  const r=await fetch(env.KV_REST_API_URL||env.UPSTASH_REDIS_REST_URL,{method:"POST",headers:{Authorization:"Bearer "+(env.KV_REST_API_TOKEN||env.UPSTASH_REDIS_REST_TOKEN)},body:JSON.stringify(cmd)});
  const j=await r.json(); if(j.error) throw Error(j.error); return j.result;
}
const all=async k=>{const a=await db("HGETALL",k)||[],o={};for(let i=0;i<a.length;i+=2)o[a[i]]=JSON.parse(a[i+1]);return o};
const now=()=>new Date(Date.now()+8*3600e3).toISOString().slice(0,16); // Singapore time
const prev=m=>new Date(Date.parse(m+"-01")-864e5).toISOString().slice(0,7);
const next=m=>new Date(Date.parse(m+"-28")+7*864e5).toISOString().slice(0,7);
const fail=(m,s=400)=>{throw Object.assign(Error(m),{status:s})};

export default async function handler(req,res){
  try{
    const b=req.body||{}, month=now().slice(0,7), grace=Number(now().slice(8,10))<=3;
    const users=await all("squad:"+month);
    const sid=(req.headers.cookie||"").match(/(?:^|; )sid=([\w-]+)/)?.[1];
    let me=sid?JSON.parse(await db("GET","s:"+sid)||"null"):null;

    if(b.action==="join"){
      const admin=!!env.ADMIN_CODE&&b.code===env.ADMIN_CODE;
      if(!admin&&(!env.SQUAD_CODE||b.code!==env.SQUAD_CODE)) fail("Wrong squad code.",401);
      const name=String(b.name||"").trim().slice(0,14), id=name.toLowerCase();
      if(!name) fail("Enter a username.");
      if(!users[id]){
        const today=now().slice(0,10);
        const day=Number(today.slice(8)), days=new Date(Date.UTC(+today.slice(0,4),+today.slice(5,7),0)).getUTCDate();
        users[id]={n:name,t:Math.round(500*(days-day+1)/days)/10};
        await db("HSETNX","squad:"+month,id,JSON.stringify(users[id]));
      }
      me={id,admin}; const token=crypto.randomUUID();
      await db("SET","s:"+token,JSON.stringify(me),"EX",34560000);
      res.setHeader("Set-Cookie",`sid=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=34560000`);
    }else if(req.method==="POST"){
      if(!me) fail("Join the squad first.",401);
      if(b.action==="again"){
        const old=(await all("squad:"+prev(month)))[me.id];
        if(users[me.id]) await db("HSETNX","squad:"+next(month),me.id,JSON.stringify({n:users[me.id].n,t:50}));
        else if(old){
          const d=Number(now().slice(8,10)), days=new Date(Date.UTC(+month.slice(0,4),+month.slice(5),0)).getUTCDate();
          users[me.id]={n:old.n,t:grace?50:Math.round(500*(days-d+1)/days)/10};
          await db("HSETNX","squad:"+month,me.id,JSON.stringify(users[me.id]));
        }
      }
      if(b.action==="read"){
        const {km,at,h}=b;
        if(!(km>0&&km<200)||typeof km!=="number"||!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(at)||!/^[0-9a-f]{64}$/.test(h)) fail("Couldn't read that screenshot.");
        if(Object.values({...await all("runs:"+month),...await all("runs:"+prev(month))}).some(x=>x.h===h)) fail("That screenshot is already used. Nice try, fatty.");
        if(!(at.startsWith(month)||(grace&&at.startsWith(prev(month))))||at>now()) fail("Only this month's runs count (last month's until the 3rd).");
        const pid=crypto.randomUUID();
        await db("SET","p:"+pid,JSON.stringify({u:me.id,km,at,h}),"EX",600);
        return res.status(200).json({pid,km,at});
      }
      if(b.action==="confirm"){
        const run=JSON.parse(await db("GET","p:"+b.pid)||"null");
        if(!run||run.u!==me.id) fail("Upload the screenshot again.");
        if(!await db("SET","lock",1,"NX","EX",10)) fail("Busy, tap confirm again.");
        try{
          const key="runs:"+run.at.slice(0,7);
          const dup=Object.values(await all(key)).some(x=>x.h===run.h||(x.u===run.u&&Math.abs(Date.parse(x.at)-Date.parse(run.at))<=300000));
          if(dup) fail("Already logged. Nice try, fatty.");
          await db("HSET",key,b.pid,JSON.stringify(run));
        }finally{await db("DEL","lock")}
      }
      if(b.action==="delete"){
        const run=JSON.parse(await db("HGET","runs:"+month,String(b.id))||"null");
        if(!run||(run.u!==me.id&&!me.admin)) fail("You can't delete that run.",403);
        await db("HDEL","runs:"+month,String(b.id));
      }
    }
    const runs=await all("runs:"+month);
    let last=null;
    if(grace){const t=Object.values(await all("squad:"+prev(month))).reduce((a,u)=>a+u.t,0), d=Object.values(await all("runs:"+prev(month))).reduce((a,r)=>a+r.km,0); if(t) last=d>=t-.05?"win":"lose";}
    res.setHeader("Cache-Control","no-store");
    const old=me?await all("squad:"+prev(month)):{};
    const t=Object.values(users).reduce((a,u)=>a+u.t,0), won=t&&Object.values(runs).reduce((a,r)=>a+r.km,0)>=t-.05;
    const ask=!me?null:!users[me.id]?(old[me.id]?"now":null):won&&!(await all("squad:"+next(month)))[me.id]?"next":null;
    res.status(200).json({ask,last,me:me&&(users[me.id]?.n||(grace&&old[me.id]?.n))||null,admin:!!me?.admin,
      players:Object.values(users),
      runs:Object.entries(runs).map(([id,r])=>({id,p:users[r.u]?.n||r.u,km:r.km,at:r.at})).sort((a,b)=>a.at.localeCompare(b.at))});
  }catch(e){ if(!e.status)console.error(e); res.status(e.status||500).json({error:e.status?e.message:"Something went wrong. Try again."}) }
}
