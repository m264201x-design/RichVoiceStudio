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
    // Normal portions must remain bit-for-bit unchanged in amplitude.
    // Only emphasized regions receive gain; limit the gain in each emphasized
    // interval so we never need to lower the volume of the entire recording.
    const targetBold=opts.strategy==='unified'?opts.boldTarget:normalLevel+opts.difference;
    const ceiling=Math.pow(10,-1/20);
    let limited=0;
    const gainRegions=regions.map(r=>{
      if(!r.bold)return {...r,measured:null,target:null,db:0,gain:1};
      const measured=measure(mono,rate,r.start,r.end);
      const target=targetBold;
      const requestedDb=Number.isFinite(measured)?Math.max(-36,Math.min(36,target-measured)):0;
      const wantedGain=Math.pow(10,requestedDb/20);
      const a=Math.max(0,Math.floor(r.start*rate)),b=Math.min(length,Math.ceil(r.end*rate));
      let localPeak=0;
      for(let ch=0;ch<buffer.numberOfChannels;ch++){
        const samples=buffer.getChannelData(ch);
        for(let j=a;j<b;j++)localPeak=Math.max(localPeak,Math.abs(samples[j]));
      }
      const safeGain=localPeak>0?ceiling/localPeak:wantedGain;
      const gain=Math.min(wantedGain,safeGain);
      if(gain<wantedGain)limited++;
      return {...r,measured,target,db:20*Math.log10(Math.max(gain,1e-12)),gain};
    });
    const output=[];
    for(let ch=0;ch<buffer.numberOfChannels;ch++)output.push(new Float32Array(buffer.getChannelData(ch)));
    // No transition fade: edit only samples within the marked emphasized intervals.
    for(const r of gainRegions){
      if(!r.bold)continue;
      const a=Math.max(0,Math.floor(r.start*rate)),b=Math.min(length,Math.ceil(r.end*rate));
      for(let ch=0;ch<output.length;ch++){
        const arr=output[ch];
        for(let j=a;j<b;j++)arr[j]*=r.gain;
      }
    }
    return {audio:encodeWav(output,rate),regions:gainRegions,peakReductionDb:0,limitedCount:limited,boldCount:bolds.length,normalLevel};
  }
  function encodeWav(channels,rate){
    const count=channels[0].length,n=channels.length,bytes=44+count*n*2,buf=new ArrayBuffer(bytes),v=new DataView(buf);
    function str(o,s){for(let i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i))}
    str(0,'RIFF');v.setUint32(4,bytes-8,true);str(8,'WAVE');str(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,n,true);
    v.setUint32(24,rate,true);v.setUint32(28,rate*n*2,true);v.setUint16(32,n*2,true);v.setUint16(34,16,true);str(36,'data');v.setUint32(40,count*n*2,true);
    let o=44;for(let i=0;i<count;i++)for(let c=0;c<n;c++){const x=Math.max(-1,Math.min(1,channels[c][i]));v.setInt16(o,x<0?Math.round(x*32768):Math.round(x*32767),true);o+=2}
    return new Blob([buf],{type:'audio/wav'});
  }
  return {process,measure};
})();