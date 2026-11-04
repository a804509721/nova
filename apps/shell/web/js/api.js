/* ===== HTTP API 封装 ===== */
export async function getJSON(url){
  const r=await fetch(url);return r.json();
}

export async function sendJSON(url,method,body){
  const opt={method:'POST',headers:{'Content-Type':'application/json'}};
  if(body!==undefined)opt.body=JSON.stringify(body);
  if(method&&method!=='POST')opt.method=method;
  const r=await fetch(url,opt);
  return r.json();
}

export const api = {
  conversations:()=>getJSON('/api/conversations'),
  conversation:(id)=>getJSON('/api/conversations/'+id),
  delConversation:(id)=>fetch('/api/conversations/'+id,{method:'DELETE'}),
  delMessage:(id,mid)=>fetch('/api/conversations/'+id+'/messages/'+mid,{method:'DELETE'}),
  upload:(name,dataB64,mime)=>sendJSON('/api/upload','POST',{name,data:dataB64,mime}),
  newConversation:(body)=>sendJSON('/api/conversations','POST',body),
  models:()=>getJSON('/api/models'),
  modelsConfig:()=>getJSON('/api/models/config'),
  putModels:(models)=>sendJSON('/api/models/config','PUT',{models}),   gatewayUsage:()=>getJSON('/api/gateway/usage'),
  gatewayConfig:()=>getJSON('/api/gateway/config'),
  saveGatewayConfig:(models)=>sendJSON('/api/gateway/config','PUT',{models}),
  testChannel:(model,channel,chan)=>sendJSON('/api/gateway/test','POST',{model,channel,chan}),
  notifications:()=>getJSON('/api/notifications'),
  readNotifications:()=>fetch('/api/notifications/read',{method:'POST'}),
  nodes:()=>getJSON('/api/nodes'),
  skills:()=>getJSON('/api/skills'),
  putSkills:(skills)=>sendJSON('/api/skills','PUT',{skills}),
  hermesSkills:()=>getJSON('/api/hermes-skills'),
  approvals:()=>getJSON('/api/approvals'),
  putApprovals:(cfg)=>sendJSON('/api/approvals','PUT',cfg),
  restartShell:()=>sendJSON('/api/shell/restart','POST',{}),
  mcp:()=>getJSON('/api/mcp'),
  files:(path)=>getJSON('/api/files?path='+encodeURIComponent(path||'')),
  fileRead:(path)=>getJSON('/api/files/read?path='+encodeURIComponent(path)),
  tasks:()=>getJSON('/api/tasks'),
  newTask:(body)=>sendJSON('/api/tasks','POST',body),
  cancelTask:(id)=>sendJSON('/api/tasks/'+id+'/cancel','POST'),
  retryTask:(id)=>sendJSON('/api/tasks/'+id+'/retry','POST'),
  delTask:(id)=>fetch('/api/tasks/'+id,{method:'DELETE'}),
  schedule:()=>getJSON('/api/schedule'),
  newSchedule:(body)=>sendJSON('/api/schedule','POST',body),
  putSchedule:(id,body)=>sendJSON('/api/schedule/'+id,'PUT',body),
  delSchedule:(id)=>fetch('/api/schedule/'+id,{method:'DELETE'}),
  projects:()=>getJSON('/api/projects'),
  newProject:(body)=>sendJSON('/api/projects','POST',body),
  setCurrentProject:(id)=>sendJSON('/api/projects/current','POST',{id}),
  putProject:(id,body)=>sendJSON('/api/projects/'+id,'PUT',body),
  delProject:(id)=>fetch('/api/projects/'+id,{method:'DELETE'}),
  memory:()=>getJSON('/api/memory'),
  addMemory:(text)=>sendJSON('/api/memory','POST',{text}),
  delMemory:(id)=>fetch('/api/memory/'+id,{method:'DELETE'}),
  search:(q)=>getJSON('/api/search?q='+encodeURIComponent(q)),
  templates:()=>getJSON('/api/templates'),
  newTemplate:(body)=>sendJSON('/api/templates','POST',body),
  putTemplate:(id,body)=>sendJSON('/api/templates/'+id,'PUT',body),
  delTemplate:(id)=>fetch('/api/templates/'+id,{method:'DELETE'}),
  runTemplate:(id,values,convId)=>sendJSON('/api/templates/run','POST',{id,values,convId}),
};