const SCOPE="https://www.googleapis.com/auth/gmail.readonly";
export default {
 async fetch(req,env){
  const url=new URL(req.url);
  const cors={"Access-Control-Allow-Origin":env.PORTAL_ORIGIN||"*","Access-Control-Allow-Methods":"GET,POST,DELETE,OPTIONS","Access-Control-Allow-Headers":"Content-Type,Authorization"};
  if(req.method==="OPTIONS")return new Response(null,{headers:cors});
  const json=(d,s=200)=>new Response(JSON.stringify(d),{status:s,headers:{...cors,"Content-Type":"application/json"}});
  if(url.pathname==="/health")return json({ok:true,service:"gmail-connect",stage:"setup-required"});
  if(url.pathname==="/oauth/start"&&req.method==="GET"){
   if(!env.GOOGLE_CLIENT_ID||!env.PUBLIC_API_URL||!env.OAUTH_STATE)return json({error:"OAuth configuration incomplete"},503);
   const state=crypto.randomUUID();
   await env.OAUTH_STATE.put(state,"pending",{expirationTtl:600});
   const u=new URL("https://accounts.google.com/o/oauth2/v2/auth");
   u.searchParams.set("client_id",env.GOOGLE_CLIENT_ID);
   u.searchParams.set("redirect_uri",env.PUBLIC_API_URL+"/oauth/callback");
   u.searchParams.set("response_type","code");
   u.searchParams.set("scope",SCOPE);
   u.searchParams.set("access_type","offline");
   u.searchParams.set("prompt","consent");
   u.searchParams.set("state",state);
   return json({url:u.toString()});
  }
  if(url.pathname==="/accounts")return json({accounts:[]});
  if(url.pathname.startsWith("/oauth/callback"))return new Response("OAuth callback setup is not complete. Configure Google credentials and finish the backend implementation.",{status:501,headers:cors});
  return json({error:"Not found"},404);
 }
};