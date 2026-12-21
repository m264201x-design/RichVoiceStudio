// Browser-only loudness processing for research prototypes.
// The K-weighted level here is an approximation, not an EBU R128 certified meter.
window.RichLoudness = (() => {
  function measure(samples, rate, begin, end) {
    const a=Math.max(0,Math.floor(begin*rate)), b=Math.min(samples.length,Math.ceil(end*rate));
    if(b<=a)return -Infinity;
    // K-like high-pass and high-shelf weighting. Calibrated approximately to LUFS.
    const hp=new Biquad(rate,'highpass',38,0,0.5),shelf=new Biquad(rate,'highshelf',1681.97,4,0.707);
    const block=Math.max(1,Math.round(rate*.4)),step=Math.max(1,Math.round(rate*.1));
    const energy=new Float64Array(b-a);
    for(let j=a;j<b;j++){const v=shelf.run(hp.run(samples[j]));energy[j-a]=v*v;}
    if(energy.length<block) {
      let sum=0;for(let i=0;i<energy.length;i++)sum+=energy[i];
      return -0.691+10*Math.log10(sum/energy.length+1e-15);
    }
    let sum=0;for(let i=0;i<block;i++)sum+=energy[i];
    const blocks=[];
    for(let p=0;p+block<=energy.length;p+=step){
      if(p>0){for(let i=p-step;i<p;i++)sum-=energy[i];for(let i=p+block-step;i<p+block;i++)sum+=energy[i];}
      const z=Math.max(0,sum/block);if(z>0&&(-0.691+10*Math.log10(z))>-70)blocks.push(z);
    }
    if(!blocks.length)return -Infinity;
    const avg=blocks.reduce((x,y)=>x+y,0)/blocks.length;
    const threshold=-0.691+10*Math.log10(avg)-10;
    const selected=blocks.filter(z=>-0.691+10*Math.log10(z)>=threshold);
    if(!selected.length)return -Infinity;
    return -0.691+10*Math.log10(selected.reduce((x,y)=>x+y,0)/selected.length);
  }
  class Biquad {
    constructor(rate,type,freq,db,q) {
      const w=2*Math.PI*freq/rate,cs=Math.cos(w),sn=Math.sin(w),A=Math.pow(10,db/40);
      let a0,a1,a2,b0,b1,b2;
      if(type==='highpass'){
        const alpha=sn/(2*q);
        b0=(1+cs)/2;b1=-(1+cs);b2=(1+cs)/2;
        a0=1+alpha;a1=-2*cs;a2=1-alpha;
      }else{
        const alpha=sn/2*Math.sqrt((A+1/A)*(1/q-1)+2),beta=2*Math.sqrt(A)*alpha;
        b0=A*((A+1)+(A-1)*cs+beta);
        b1=-2*A*((A-1)+(A+1)*cs);
        b2=A*((A+1)+(A-1)*cs-beta);
        a0=(A+1)-(A-1)*cs+beta;
        a1=2*((A-1)-(A+1)*cs);
        a2=(A+1)-(A-1)*cs-beta;
      }
      this.b0=b0/a0;this.b1=b1/a0;this.b2=b2/a0;this.a1=a1/a0;this.a2=a2/a0;this.x1=0;this.x2=0;this.y1=0;this.y2=0;
    }
    run(x){let y=this.b0*x+this.b1*this.x1+this.b2*this.x2-this.a1*this.y1-this.a2*this.y2;this.x2=this.x1;this.x1=x;this.y2=this.y1;this.y1=y;return y;}
  }
  function process(buffer,bounds,opts) {
    const rate=buffer.sampleRate,length=buffer.length,duration=buffer.duration;
    const ordered=[...bounds].filter(x=>Number.isFinite(x.start)&&Number.isFinite(x.end)&&x.end>x.start)
      .map(x=>({start:Math.max(0,x.start),end:Math.min(duration,x.end)}))
      .sort((a,b)=>a.start-b.start);
    const regions=[];let cursor=0;
    for(const r of ordered){if(r.start>cursor)regions.push({start:cursor,end:r.start,bold:false});if(r.end>cursor){regions.push({start:Math.max(cursor,r.start),end:r.end,bold:true});cursor=r.end;}}
    if(cursor<duration)regions.push({start:cursor,end:duration,bold:false});
    if(!regions.length)regions.push({start:0,end:duration,bold:false});
    const mono=new Float32Array(length);
    for(let c=0;c<buffer.numberOfChannels;c++){const arr=buffer.getChannelData(c);for(let i=0;i<length;i++)mono[i]+=arr[i]/buffer.numberOfChannels;}
    const normal=[...regions].filter(x=>!x.bold),bolds=regions.filter(x=>x.bold);
    function groupLevel(list){
      const measurements=list.map(r=>({value:measure(mono,rate,r.start,r.end),weight:r.end-r.start})).filter(r=>Number.isFinite(r.value));
      if(!measurements.length)return -30;
      const weighted=measurements.reduce((a,v)=>a+v.value*v.weight,0);
      return weighted/measurements.reduce((a,v)=>a+v.weight,0);
    }
    const normalLevel=groupLevel(normal);
    if(!Number.isFinite(normalLevel))throw Error('通常部分のラウドネスを測定できません。');
    const differenceLU=Number.isFinite(opts.difference)?opts.difference:20;
    if(differenceLU!==20)throw Error('強調差は20 LUに固定されています。');
    // A single whole-recording reference level is used for every bold region.
    // The gain for each phrase is calculated from its own measured loudness.
    const targetBold=normalLevel+20;
    const gainRegions=regions.map(r=>{
      const measured=measure(mono,rate,r.start,r.end);
      if(!r.bold)return {...r,measured,target:normalLevel,db:0,gain:1};
      if(!Number.isFinite(measured))throw Error('強調箇所のラウドネスを測定できません（'+r.start.toFixed(2)+'秒）。');
      const db=targetBold-measured;
      if(!Number.isFinite(db)||db>80||db< -80)throw Error('20 LU差を安全に設定できない強調箇所があります（'+r.start.toFixed(2)+'秒）。');
      return {...r,measured,target:targetBold,db,gain:Math.pow(10,db/20)};
    });
    const output=[];
    for(let c=0;c<buffer.numberOfChannels;c++)output.push(new Float32Array(buffer.getChannelData(c)));
    const verifiedMono=new Float32Array(length);
    const resultDifferences=[];
    const normalReference=normalLevel;
    let peak=0;
    // Each interval is measured again after applying the intended gain.
    // Correct numerical/measurement deviations iteratively instead of
    // rejecting an entire lecture because one short word differs by 0.25 LU.
    for(const r of gainRegions){
      if(!r.bold)continue;
      const a=Math.max(0,Math.floor(r.start*rate)),b=Math.min(length,Math.ceil(r.end*rate));
      let currentGain=r.gain;
      let measuredAfter=-Infinity;
      for(let attempt=0;attempt<5;attempt++){
        for(let j=a;j<b;j++){
          let monoValue=0;
          for(let c=0;c<output.length;c++){
            const value=buffer.getChannelData(c)[j]*currentGain;
            output[c][j]=value;monoValue+=value/output.length;
          }
          verifiedMono[j]=monoValue;
        }
        measuredAfter=measure(verifiedMono,rate,r.start,r.end);
        if(!Number.isFinite(measuredAfter))break;
        const error=(normalReference+20)-measuredAfter;
        if(Math.abs(error)<=0.1)break;
        const correction=Math.pow(10,Math.max(-12,Math.min(12,error))/20);
        currentGain*=correction;
        if(!Number.isFinite(currentGain)||currentGain>1e5)break;
      }
      r.gain=currentGain;
      r.db=20*Math.log10(Math.max(1e-12,currentGain));
      if(Number.isFinite(measuredAfter))resultDifferences.push(measuredAfter-normalReference);
      else resultDifferences.push(NaN);
    }
    for(const out of output)for(let j=0;j<length;j++)peak=Math.max(peak,Math.abs(out[j]));
    const maxDeviation=resultDifferences.reduce((max,v)=>Number.isFinite(v)?Math.max(max,Math.abs(v-20)):Infinity,0);
    const allVerified=resultDifferences.every(v=>Number.isFinite(v)&&Math.abs(v-20)<=0.25);
    const ceiling=Math.pow(10,-1/20),scale=peak>ceiling?ceiling/peak:1;
    if(scale<1)for(const out of output)for(let j=0;j<length;j++)out[j]*=scale;
    return {audio:encodeWav(output,rate),regions:gainRegions,peakReductionDb:20*Math.log10(scale),boldCount:bolds.length,normalLevel,measuredDifferenceLU:resultDifferences.every(Number.isFinite)&&resultDifferences.length?resultDifferences.reduce((a,b)=>a+b,0)/resultDifferences.length:null,maxDifferenceErrorLU:maxDeviation,allVerified};
  }
  function encodeWav(channels,rate){
    const count=channels[0].length,n=channels.length,bytes=44+count*n*2,buf=new ArrayBuffer(bytes),v=new DataView(buf);
    function str(o,s){for(let i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i))}
    str(0,'RIFF');v.setUint32(4,bytes-8,true);str(8,'WAVE');str(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,n,true);
    v.setUint32(24,rate,true);v.setUint32(28,rate*n*2,true);v.setUint16(32,n*2,true);v.setUint16(34,16,true);str(36,'data');v.setUint32(40,count*n*2,true);
    let o=44;for(let i=0;i<count;i++)for(let c=0;c<n;c++){const x=Math.max(-1,Math.min(1,channels[c][i]));v.setInt16(o,x<0?Math.round(x*32768):Math.round(x*32767),true);o+=2}
    return new Blob([buf],{type:'audio/wav'});
  }
  // Browser port of preliminary experiment rich_voice_full.py:
  // synthesize ordinary/bold chunks separately, normalize each chunk to
  // -25/-5 approximate LUFS, then concatenate with pauses.
  function pitchShiftPcm(input, semitones) {
    // Phase-vocoder stretch followed by resampling. Keeps exactly the same
    // sample count, unlike playbackRate changes. Applied to emphasized chunks only.
    const st=Number(semitones);
    if(!Number.isFinite(st)||Math.abs(st)<0.001)return input;
    const ratio=Math.pow(2,st/12),nfft=1024,analysisHop=256;
    const synthesisHop=Math.max(1,Math.round(analysisHop*ratio));
    const actualStretch=synthesisHop/analysisHop;
    const n=input.length,frames=Math.ceil((n-1)/analysisHop)+1;
    const outLength=(frames-1)*synthesisHop+nfft;
    const output=new Float32Array(outLength),weights=new Float32Array(outLength);
    const real=new Float64Array(nfft),imag=new Float64Array(nfft);
    const previous=new Float64Array(nfft/2+1),phases=new Float64Array(nfft/2+1);
    const window=new Float64Array(nfft);
    for(let i=0;i<nfft;i++)window[i]=0.5-0.5*Math.cos(2*Math.PI*i/(nfft-1));
    function fft(inverse){
      let j=0;
      for(let i=1;i<nfft;i++){
        let bit=nfft>>1;
        for(;j&bit;bit>>=1)j^=bit;
        j^=bit;
        if(i<j){let t=real[i];real[i]=real[j];real[j]=t;t=imag[i];imag[i]=imag[j];imag[j]=t;}
      }
      for(let size=2;size<=nfft;size<<=1){
        const angle=(inverse?2:-2)*Math.PI/size,wr=Math.cos(angle),wi=Math.sin(angle);
        for(let start=0;start<nfft;start+=size){
          let cr=1,ci=0;
          for(let k=0;k<size/2;k++){
            const a=start+k,b=a+size/2;
            const tr=cr*real[b]-ci*imag[b],ti=cr*imag[b]+ci*real[b];
            real[b]=real[a]-tr;imag[b]=imag[a]-ti;
            real[a]+=tr;imag[a]+=ti;
            const nr=cr*wr-ci*wi;ci=cr*wi+ci*wr;cr=nr;
          }
        }
      }
      if(inverse)for(let i=0;i<nfft;i++){real[i]/=nfft;imag[i]/=nfft;}
    }
    for(let frame=0;frame<frames;frame++){
      const start=frame*analysisHop,write=frame*synthesisHop;
      for(let i=0;i<nfft;i++){real[i]=(input[start+i]||0)*window[i];imag[i]=0;}
      fft(false);
      for(let k=0;k<=nfft/2;k++){
        const a=real[k],b=imag[k],mag=Math.hypot(a,b),phase=Math.atan2(b,a);
        if(frame===0)phases[k]=phase;
        else {
          const expected=2*Math.PI*k*analysisHop/nfft;
          let delta=phase-previous[k]-expected;
          delta-=2*Math.PI*Math.round(delta/(2*Math.PI));
          phases[k]+=(expected+delta)*actualStretch;
        }
        previous[k]=phase;
        real[k]=mag*Math.cos(phases[k]);
        imag[k]=mag*Math.sin(phases[k]);
      }
      imag[0]=0;imag[nfft/2]=0;
      for(let k=1;k<nfft/2;k++){real[nfft-k]=real[k];imag[nfft-k]=-imag[k];}
      fft(true);
      for(let i=0;i<nfft;i++){
        const w=window[i],p=write+i;
        output[p]+=real[i]*w;
        weights[p]+=w*w;
      }
    }
    for(let i=0;i<outLength;i++)if(weights[i]>1e-8)output[i]/=weights[i];
    const shifted=new Float32Array(n);
    // Resample the lengthened pitch-preserving signal to original duration.
    // This changes fundamental frequency while preserving phrase duration.
    for(let i=0;i<n;i++){
      const pos=i*actualStretch,j=Math.floor(pos),f=pos-j;
      shifted[i]=(output[j]||0)*(1-f)+(output[j+1]||0)*f;
    }
    return shifted;
  }
  function processSplitChunks(chunks,options={}) {
    const rate=chunks[0]?.buffer?.sampleRate;
    if(!rate||!chunks.length)throw Error('合成した音声がありません。');
    if(chunks.some(c=>!c.buffer||c.buffer.sampleRate!==rate))throw Error('音声のサンプルレートが一致しません。');
    const targetNormal=-25,targetBold=-5,margin=Math.max(0,Math.min(1000,Number(options.pauseMs)||0));
    const sentencePauseMs=Math.max(0,Math.min(1000,(options.sentencePauseMs==null?100:Number(options.sentencePauseMs))));
    const pad=Math.round(rate*0.012),pauseSamples=Math.round(rate*margin/1000),sentencePauseSamples=Math.round(rate*sentencePauseMs/1000);
    const keepNaturalSentencePauses=options.keepNaturalSentencePauses===true;
    const endsSentenceOrParagraph=text=>/[。！？!?](?:[\s\u3000]*)$/.test(text)||/[\r\n][\s\u3000]*$/.test(text);
    // Use exactly the same measurement method for reference and pitch-raised speech.
    function trimmedMono(buffer,label,keepTrailingSilence=false){
      const mono=new Float32Array(buffer.length);
      for(let channel=0;channel<buffer.numberOfChannels;channel++){
        const pcm=buffer.getChannelData(channel);
        for(let i=0;i<mono.length;i++)mono[i]+=pcm[i]/buffer.numberOfChannels;
      }
      let first=-1,last=-1;
      for(let i=0;i<mono.length;i++)if(Math.abs(mono[i])>55/32768){if(first<0)first=i;last=i;}
      if(first<0)throw Error('合成された区間が無音です: '+String(label).slice(0,20));
      const a=Math.max(0,first-pad),b=keepTrailingSilence?mono.length:Math.min(mono.length,last+pad+1);
      return mono.slice(a,b);
    }
    function chunkLoudness(signal,label){
      if(!signal.length)throw Error('音声が空です: '+String(label).slice(0,20));
      let measured;
      if(signal.length<Math.round(rate*.6)){
        const repeated=new Float32Array(Math.ceil(rate*.6/signal.length)*signal.length);
        for(let k=0;k<repeated.length;k++)repeated[k]=signal[k%signal.length];
        measured=measure(repeated,rate,0,repeated.length/rate);
      }else measured=measure(signal,rate,0,signal.length/rate);
      if(!Number.isFinite(measured))throw Error('ラウドネスを測定できません: '+String(label).slice(0,20));
      return measured;
    }
    const processed=[];let total=0,pitchMatched=0,maxPitchDelta=0;
    for(const chunk of chunks){
      // Preserve the pitch-raised waveform, changing only its gain to match
      // a separately synthesized zero-emphasis reading of the same phrase.
      // Do not discard the natural sentence-ending or paragraph pause;
      // only trim the extra silence at a normal emphasis-split boundary.
      let signal=trimmedMono(chunk.buffer,chunk.text,keepNaturalSentencePauses&&endsSentenceOrParagraph(chunk.text));
      if(chunk.bold&&options.postPitchSemitones){
        signal=pitchShiftPcm(signal,options.postPitchSemitones);
      }
      let gain=1;
      if(options.normalizeLoudness!==false){
        const target=options.equalizeAllToNormal?targetNormal:(chunk.bold?targetBold:targetNormal);
        gain=Math.pow(10,(target-chunkLoudness(signal,chunk.text))/20);
      }else if(chunk.bold&&options.matchPitchReference){
        if(!chunk.referenceBuffer||chunk.referenceBuffer.sampleRate!==rate)
          throw Error('通常音高の比較音声がありません: '+String(chunk.text).slice(0,20));
        const reference=trimmedMono(chunk.referenceBuffer,chunk.text);
        const delta=chunkLoudness(reference,chunk.text)-chunkLoudness(signal,chunk.text);
        gain=Math.pow(10,delta/20);
        pitchMatched++;
        maxPitchDelta=Math.max(maxPitchDelta,Math.abs(delta));
      }
      if(!Number.isFinite(gain)||gain>100000)throw Error('音量補正値が異常です: '+String(chunk.text).slice(0,20));
      const previous=processed[processed.length-1];
      const sentenceBoundary=previous&&/[。！？!?][\s\u3000]*$/.test(previous.text);
      // A full-stop pause is independent of the tiny emphasis-boundary gap.
      // Avoid adding both pauses at the same boundary.
      const insertPause=!!previous&&(chunk.bold||previous.bold);
      // Add an explicit pause only after the manuscript's three identified sentence endings.
      // Keep Azure's natural silence as well; all other sentence boundaries remain unchanged.
      const targetedSentencePause=!!sentenceBoundary&&Array.isArray(options.sentencePauseAfter)&&
        options.sentencePauseAfter.some(phrase=>previous.text.trimEnd().endsWith(phrase));
      if(previous)total+=targetedSentencePause?sentencePauseSamples:
        (sentenceBoundary?(keepNaturalSentencePauses?0:sentencePauseSamples):(insertPause?pauseSamples:0));
      processed.push({text:chunk.text,bold:chunk.bold,data:signal,gain,start:total/rate,end:(total+signal.length)/rate,insertPause});
      total+=signal.length;
    }
    const final=new Float32Array(total);
    for(const part of processed){
      let pos=Math.round(part.start*rate);
      for(let i=0;i<part.data.length;i++)final[pos+i]=part.data[i]*part.gain;
    }
    let peak=0;for(let i=0;i<final.length;i++)peak=Math.max(peak,Math.abs(final[i]));
    const limit=Math.pow(10,-1/20);
    const correction=peak>limit?limit/peak:1;
    if(correction<1)for(let i=0;i<final.length;i++)final[i]*=correction;
    return {audio:encodeWav([final],rate),segments:processed.map(({text,bold,start,end})=>({text,bold,start,end})),
      boldCount:processed.filter(c=>c.bold).length,pitchMatched,maxPitchDelta,peakReductionDb:20*Math.log10(correction),duration:total/rate};
  }
  return {process,measure,processSplitChunks};
})();