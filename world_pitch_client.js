// Experimental WORLD pitch service client. This never touches loudness.js or the SSML pitch mode.
window.RichWorldPitch = (() => {
  const endpoint='http://127.0.0.1:8765';
  let diagnostics=[];
  async function check() {
    let response;
    try {
      response=await fetch(endpoint+'/health',{method:'GET',cache:'no-store',signal:AbortSignal.timeout(5000)});
    } catch(error) {
      throw Error('WORLD補助プログラムに接続できません。world_pitch_server.py をWindowsで起動してください（127.0.0.1:8765）。'+error.message);
    }
    if(!response.ok)throw Error('WORLD補助プログラムが利用できません（HTTP '+response.status+'）。');
    const status=await response.json();
    if(!status.world)throw Error('WORLD補助プログラムでPyWORLDが使えません。起動時のエラーを確認してください。');
    return status;
  }
  async function raise(wavBlob,semitones) {
    const semis=Number(semitones);
    if(!Number.isFinite(semis)||semis<0||semis>7)throw Error('音高変化は0〜7半音で設定してください。');
    let response;
    try {
      response=await fetch(endpoint+'/pitch?semitones='+encodeURIComponent(semis),{
        method:'POST',
        body:wavBlob,
        signal:AbortSignal.timeout(120000)
      });
    } catch(error) {
      throw Error('WORLD音高加工に接続できません：'+error.message);
    }
    if(!response.ok) {
      const message=(await response.text()).slice(0,350);
      throw Error('WORLD音高加工エラー（HTTP '+response.status+'）：'+message);
    }
    const measured=Number(response.headers.get('X-RichWorld-Effective-Semitones'));
    diagnostics.push(Number.isFinite(measured)&&response.headers.has('X-RichWorld-Effective-Semitones')?measured:null);
    const output=await response.blob();
    if(output.size<44)throw Error('WORLDから正常な音声が返りませんでした。');
    return new Blob([output],{type:'audio/wav'});
  }
  return {check,raise,reset:()=>{diagnostics=[]},diagnostics:()=>[...diagnostics]};
})();
