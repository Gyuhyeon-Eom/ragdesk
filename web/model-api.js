// Called only after the user has seen and approved the exact outgoing excerpts.
// Do not persist the token or send local document names, handles, paths, or chat history.
let session;
async function endpoint(signal) {
  const response = await fetch(new URL('./model-origin.json', import.meta.url), {
    signal, mode: 'same-origin', credentials: 'omit', redirect: 'error', cache: 'no-store',
  });
  if (!response.ok) throw new Error('모델 서버 주소를 확인할 수 없습니다. 원문 검색은 계속 사용할 수 있습니다.');
  const {origin} = await response.json();
  if (typeof origin !== 'string' || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(origin)) {
    throw new Error('모델 서버 주소가 올바르지 않아 전송하지 않았습니다.');
  }
  return origin;
}
function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
async function post(origin, action, token, data, signal) {
  const response = await fetch(`${origin}/v1/${action}`, {
    method:'POST', mode:'cors', credentials:'omit', redirect:'error', cache:'no-store',
    referrerPolicy:'no-referrer', signal, headers:{'Content-Type':'application/json','Authorization':`Bearer ${token}`},
    body:JSON.stringify(data),
  });
  if (!response.ok) {
    if (response.status===401) session=undefined;
    const messages={401:'연결이 만료되었습니다. 내용을 확인한 뒤 다시 보내세요.',403:'이 페이지에서는 모델 연결이 허용되지 않습니다.',429:'공용 모델 사용 한도에 도달했습니다. 잠시 후 다시 시도하세요.',503:'다른 요청을 처리 중이거나 모델 서버가 꺼져 있습니다.',504:'모델 응답 시간이 초과되었습니다.'};
    throw new Error(messages[response.status] || `모델 요청 실패 (HTTP ${response.status}). 원문 검색은 계속 사용할 수 있습니다.`);
  }
  return (await response.json()).result;
}
export async function askModel(question,hits,{signal}={}) {
  if(typeof question!=='string'||!question.trim()||[...question].length>4096||!Array.isArray(hits)||hits.length<1||hits.length>3)throw new Error('질문과 전송할 문단을 확인하세요.');
  const texts=hits.map(hit=>hit.text);
  if(texts.some(t=>typeof t!=='string'||!t.trim()||[...t].length>1600))throw new Error('전송할 문단이 비었거나 너무 깁니다.');
  const controller=new AbortController();
  const stop=()=>controller.abort();
  if(signal?.aborted)stop();else signal?.addEventListener('abort',stop,{once:true});
  const timer=setTimeout(stop,145000);
  try {
    const origin=await endpoint(controller.signal);
    if(!session || session.origin!==origin){
      const token=newToken();
      if(await post(origin,'enroll',token,{},controller.signal)!=='approved')throw new Error('모델 사용 승인을 확인하지 못했습니다.');
      session={origin,token};
    }
    const result=await post(origin,'answer',session.token,{question,texts},controller.signal);
    if(!result||typeof result.answer!=='string'||!result.answer.trim()||!Array.isArray(result.evidence))throw new Error('모델 응답 형식을 확인하지 못했습니다. 원문을 확인하세요.');
    if(!result.evidence.length||!result.evidence.every(e=>Number.isInteger(e?.id)&&e.id>=1&&e.id<=texts.length&&typeof e.quote==='string'&&e.quote.trim()&&texts[e.id-1].includes(e.quote.trim())))return {answer:'검색한 문단에서 답을 뒷받침하는 인용문을 확인하지 못했습니다. 원문을 확인해 주세요.',evidence:[]};
    return {answer:result.answer,evidence:result.evidence.map(({id,quote})=>({id,quote:quote.trim()}))};
  } catch(error){
    if(error.name==='AbortError')throw new Error('요청이 취소되었거나 응답 시간이 초과되었습니다. 자동으로 재전송하지 않습니다.');
    if(error instanceof TypeError)throw new Error('Mac mini 모델 서버에 연결할 수 없습니다. 브라우저의 원문 검색은 계속 사용할 수 있습니다.');
    throw error;
  } finally{clearTimeout(timer);signal?.removeEventListener('abort',stop);}
}
