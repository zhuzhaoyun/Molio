// Original vector plates. Orthographic projections share a fine, printed grid.
const repeat=(n,fn)=>Array.from({length:n},(_,i)=>fn(i)).join('')
const line=(x,y,a,b,sty='')=>`<path d="M${x} ${y}L${a} ${b}" ${sty}/>`
const svg=(w,h,d)=>`<svg aria-hidden="true" viewBox="0 0 ${w} ${h}" fill="none" stroke="currentColor" stroke-width="1" stroke-linejoin="round" stroke-linecap="round">${d}</svg>`
function plate(){
  const r=n=>Math.round(n*10)/10
  const xy=(u,v,z=0)=>[r(293+u*133-v*100),r(155+u*54+v*67-z)]
  const pt=(...p)=>xy(...p).join(',')
  const sheet=(z,fill,alpha)=>`<g transform="translate(0 ${-z})" stroke="#665a49" opacity="${alpha}"><path d="M${pt(-1,-1)}L${pt(1,-1)} ${pt(1,1)} ${pt(-1,1)}Z" fill="${fill}"/>
    ${repeat(21,i=>line(...xy(-1+i/10,-1),...xy(-1+i/10,1),'opacity=".32" stroke-width=".65"')+line(...xy(-1,-1+i/10),...xy(1,-1+i/10),'opacity=".32" stroke-width=".65"'))}</g>`
  const surface=(a,b)=>{const hill=(x,y,w)=>Math.exp(-((a-x)**2+(b-y)**2)/w)
    return 8+101*hill(-.14,-.35,.165)+57*hill(.5,.2,.115)+39*hill(-.57,.45,.14)+5*Math.sin(5*a+3*b)}
  const p=(u,v)=>pt(u,v,surface(u,v))
  const mesh=repeat(38,i=>{
    const v=i/19-1, v2=v+1/19
    return '<path d="M'+repeat(49,j=>p(j/24-1,v)+' ')+repeat(49,j=>p(1-j/24,v2)+' ')+'Z" fill="#f6c09c"/>'+
      repeat(49,j=>`<path d="M${p(j/24-1,v)}L${p(j/24-1,v2)}"/>`)
  })
  const point=(u,v,tx,ty,label)=>{
    const [x,y]=xy(u,v,surface(u,v))
    return `<path d="M${x} ${y}V${ty}H${tx}" stroke="#493e36" stroke-dasharray="3 4"/>
      <circle cx="${x}" cy="${y}" r="5" stroke="#fff9ed" fill="#ad4022" stroke-width="2"/>
      <text x="${tx+(tx>x?6:-6)}" y="${ty+4}" text-anchor="${tx>x?'start':'end'}" fill="#884125" stroke="none" font-size="12" font-family="monospace">${label}</text>`
  }
  return svg(582,380,`<defs><pattern id="dot" width="14" height="14" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r=".85" stroke="none" fill="#a7754b" opacity=".35"/></pattern>
  <radialGradient id="fade"><stop offset=".54" stop-color="white"/><stop offset="1" stop-color="black"/></radialGradient><mask id="veil"><rect width="582" height="380" fill="url(#fade)"/></mask></defs>
  <rect width="582" height="380" stroke="none" fill="url(#dot)" mask="url(#veil)"/>
  <g stroke="#b69e84" stroke-width=".85" stroke-dasharray="4 5">
  ${[[-1,-1],[-1,1],[1,1],[1,-1]].map(([i,j])=>line(...xy(i,j,-85),...xy(i,j,24))).join('')}
  ${line(...xy(-1.25,1),...xy(1.25,1))}${line(...xy(1,-1.25),...xy(1,1.25))}</g>
  ${sheet(-77,'#ebddc9',.62)}${sheet(-57,'#faf4e7',.92)}
  <g transform="matrix(1 .406 -.8 .536 260 95)" fill="#9a8268" stroke="none">${repeat(13,i=>`<rect x="18" y="${18+i*16}" width="${i%4===3?95:200}" height="4"/>`)}</g>
  ${sheet(-30,'#fffaf0',.97)}
  <g stroke="#bf5229" stroke-width=".94">${mesh}</g>
  ${point(-.14,-.35,385,9,'E01')}${point(.5,.2,469,62,'R04')}${point(-.57,.45,87,70,'H05')}
  ${[[68,275],[493,255],[217,35]].map(([x,y])=>line(x-4,y,x+4,y)+line(x,y-4,x,y+4)).join('')}`)
}
function cover(k){
 const c=['#ae4f2f','#29675d','#435892'][k], pale=['#f7e6d8','#e0ece5','#e5e9f5'][k]
 const hatch=`<defs><pattern id="h${k}" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M0 0V4" stroke="${c}" stroke-width="1.4"/></pattern></defs>`
 const base=`<rect width="400" height="150" fill="${pale}" stroke="none"/>`
 let art=''
 if(k===0){
  art=`<circle cx="132" cy="65" r="40" fill="#dd8155" stroke="none"/>`
  for(const [x,y,w,h] of [[44,174,38,89],[72,152,64,72],[136,173,66,140],[211,172,73,120],[284,172,58,88],[171,155,87,89],[90,166,80,50],[279,180,78,66]]){
   const a=w*.65,b=w*.35,d=w*.24
   art+=`<g transform="translate(${x} ${y-h})"><path d="M0 0l${a} ${-d} ${b} ${d*.62}v${h}l${-b} ${-d*.62} ${-a} ${d}Z" fill="${pale}"/>
   <path d="M${a} ${-d}l${b} ${d*.62}v${h}l${-b} ${-d*.62}Z" fill="url(#h0)"/>
   ${repeat(Math.floor(h/6),j=>line(0,j*6+4,a,j*6+4-d))}
   ${repeat(4,j=>line(a*j/4,-d*j/4,a*j/4,h-d*j/4))}</g>`
  }
 }else if(k===1){
  art=`<circle cx="276" cy="43" r="25" fill="#80aa91" stroke="none"/>`
  for(let i=0;i<33;i++)art+=`<path d="M-5 ${50+i*2} Q47 ${19+i*2} 110 ${57+i*1.64}T230 ${65+i*1.5}T401 ${36+i*2.2}" stroke-width=".65" opacity=".56"/>`
  art+=`<path fill="${pale}" d="M-5 100Q200 -3 405 100V128H320Q283 47 252 128H246C234 42 166 42 154 128H148Q117 47 80 128H-5Z"/>
  ${repeat(4,i=>`<path d="M0 ${90+i*4} Q200 ${-12+i*4} 400 ${90+i*4}"/>`)}
  ${repeat(36,i=>{const t=i/35;return line(t*400,90-204*t*(1-t),t*400,80-204*t*(1-t),'stroke-width="2"')})}
  ${repeat(3,i=>repeat(6,j=>`<path d="M${80+i*80-j*1.5} 128Q${120+i*80} ${(i===1?-9:41)-j*4} ${160+i*80+j*1.5} 128" />`))}
  <rect x="0" y="124" width="400" height="30" fill="${pale}" stroke="none"/>
  ${repeat(66,i=>line(i*71%400,125+i*7%25,i*71%400+30+i%30,125+i*7%25,'stroke-width=".8"'))}`
 }else{
  art=`<g transform="translate(199 73) rotate(-14)">
  ${repeat(36,i=>`<ellipse rx="${52+i*1.7}" ry="${18+i*1.1}" transform="rotate(${i*4})" stroke-width=".8"/>`)}
  <circle r="9" fill="${c}"/><circle cx="112" r="5" fill="${c}"/><circle cx="-93" cy="-48" r="4" fill="${c}"/>
  <path d="M-180 0H180M-98 -80L98 80" stroke-dasharray="3 5"/></g>`
 }
 return svg(400,150,base+hatch+`<g stroke="${c}">${art}</g>`)
}
