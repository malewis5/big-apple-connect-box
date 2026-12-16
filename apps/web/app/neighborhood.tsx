import { useId } from "react";

const ink = "#094c40";
const mint = "#72deb1";
const sun = "#ffcb61";
const pen = {
  fill: "none",
  stroke: ink,
  strokeWidth: 3,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

// All three views use the same case, vents, feet and single green light.
const box = (
  <g {...pen}>
    <path fill={ink} d="M12 158h18v11H12zm90 0h18v11h-18z" />
    <path fill="#a0decc" d="M2 122q0-5 6-11l22-19q4-4 13-4h92q12 0 12 12v34q0 7-6 12l-17 14q-5 5-12 5H14q-12 0-12-12Z" />
    <path fill="#fffef5" d="M3 116q1-3 5-6l22-18q4-4 13-4h92q8 0 10 5l-24 24Z" />
    <rect x="2" y="112" width="123" height="53" rx="10" fill="white" />
    <path d="M3 147h121l22-19M44 99l6-5m4 5 6-5m4 5 6-5m4 5 6-5m4 5 6-5" stroke="#75bca8" strokeWidth="2" />
    <path d="M132 115v7m6-13v7M78 155h34" strokeWidth="2" />
    <circle cx="21" cy="131" r="6" fill="#52df93" />
  </g>
);

// The straight ends tuck under the boots. The bend clears the front of the sill.
const ethernet = "M151 137H156 C176 137 165 180 192 180 S208 137 228 137 H233";
const plug = (
  <g {...pen}>
    <rect x="-5" y="-10" width="10" height="20" rx="2" fill={ink} />
    <path fill="#fff1be" d="M0-9h10l7 3v12l-7 3H0Z" />
    <path d="M5-4v8m5-7v6" strokeWidth="2" />
  </g>
);

const aerials = "m260 99-10-78q-1-8 6-9 6-1 7 6l11 81zm101 2 10-82q1-8 8-7 6 1 5 9l-10 81z";
const connected = (
  <g {...pen}>
    <g fill="#87bdac" stroke="none">
      <ellipse cx="77" cy="165" rx="76" ry="10" />
      <ellipse cx="312" cy="156" rx="80" ry="10" />
    </g>
    {/* Backlight the aerials so they stay distinct against the darker roofs. */}
    <path d={aerials} stroke="#e5fae2" strokeWidth="8" />
    <path fill="#286b5e" d={aerials} />
    <path stroke="#b7f3db" strokeWidth="2" d="m255 22 5 37m117-37-4 33" />
    <path fill={ink} d="M248 145h18v14h-18zm96 0h18v14h-18z" />
    <path fill="#0e554e" d="M232 116q0-5 5-9l22-17q4-3 11-3h108q10 0 10 10v27q0 6-5 10l-20 16q-4 4-10 4H242q-10 0-10-10z" />
    <path fill="#55b798" d="m234 109 25-19q4-3 11-3h108q6 0 8 4l-25 22Z" />
    <rect x="232" y="109" width="133" height="45" rx="9" fill="#103f38" />
    <path d="M243 116h106m-61-16 7-6m3 6 7-6m3 6 7-6m3 6 7-6m3 6 7-6" stroke="#89d6bb" strokeWidth="2" />
    <path d="M295 131v4m13-4v4m13-4v4m13-4v4" stroke="#95f9a4" strokeWidth="6" />
    <path d="M372 119v13m6-18v13" stroke="#62b09e" />
    {box}
    <path d={ethernet} strokeWidth="12" />
    <path d={ethernet} stroke={sun} strokeWidth="6" />
    <g transform="translate(140 137)">{plug}</g>
    <g transform="translate(244 137) scale(-1 1)">{plug}</g>
  </g>
);

const cutting = (
  <g {...pen}>
    <ellipse cx="78" cy="404" rx="53" ry="7" stroke="none" fill="#83bca7" />
    <path fill="#edfffc" d="M51 317h49v10c0 9 10 8 10 22v42q0 13-14 13H54q-13 0-13-13v-42c0-14 10-14 10-22z" />
    <path fill="#8ce3cd" stroke="none" d="M43 350q19 4 37 0t28 0v42q0 10-12 10H54q-11 0-11-10z" />
    <path d="M76 355c4-63-7-94 32-125M75 316q-8-31-36-44m36 19q-3-25-21-44m24 60q9-23 40-30" />
    <path d="M76 355c1 18-19 15-9 36m8-28c0 11 20 12 14 25m-22-16-7 3" stroke="#30866e" strokeWidth="2" />
    <rect x="46" y="313" width="59" height="11" rx="5" fill="#c5f2df" />
    <path stroke="white" strokeWidth="5" d="M51 347v28m0 9v3" />
    <path fill="#25956b" d="M56 283c4-23-24-32-46-23 14 6 13 40 46 23m34 7c-2-24 31-35 52-20-18 4-22 33-52 20M65 259c-21 5-39-23-31-52 6 15 45 6 31 52" />
    <path fill={mint} d="M93 247c-14-28 20-45 41-44-10 14-2 47-41 44M53 279q-21-17-43-19c14 6 13 40 43 19" />
    <path strokeWidth="2" d="m64 257-17-29m47 18 25-29m-27 72 31-14" />
  </g>
);

// Two times of day share the same sill. On small screens the SVG viewport
// crops the upper sky; lower the sun, moon and tower into the remaining panes.
export function ApartmentWindow() {
  const sky = useId();
  return <WindowScene sky={sky} className="block aspect-[9/5] w-full lg:aspect-[5/4]" />;
}

// The share card uses the desktop scene at a fixed size without browser CSS.
export function WindowScene({ sky, ...dimensions }: { sky: string; className?: string; width?: number; height?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 600 480"
      preserveAspectRatio="xMidYMax slice"
      {...dimensions}
      {...pen}
    >
      <defs>
        <linearGradient id={`${sky}-day`} x2="0" y2="1">
          <stop stopColor="#89e0c6" />
          <stop offset=".68" stopColor="#fff3cb" />
        </linearGradient>
        <linearGradient id={`${sky}-night`} x2="0" y2="1">
          <stop stopColor="#123f58" />
          <stop offset=".52" stopColor="#488492" />
          <stop offset=".88" stopColor="#ffc49a" />
        </linearGradient>
      </defs>
      <g className="max-lg:translate-y-[146px] max-lg:scale-y-[.6]">
        <path fill="#d6f5e7" d="M35 365V186C35-49 565-49 565 186v179Z" />
        <path fill={`url(#${sky}-day)`} d="M54 347V187C54 78 172 29 300 29v318Z" />
        <path fill={`url(#${sky}-night)`} d="M546 347V187C546 78 428 29 300 29v318Z" />
        <path fill="#dcf9e9" d="M289 29h22v320h-22z" />
        <path d="M299 31v304m-258 8V186c0-215 518-215 518 0v157" stroke="white" strokeWidth="5" />
      </g>
      <g stroke="none">
        <g className="max-lg:translate-x-[44px] max-lg:translate-y-[112px] max-lg:scale-[.75]">
          <circle cx="123" cy="140" r="41" fill={sun} />
          <path fill="#fffced" d="M65 163q0-9 19-9c6-23 36-18 39-1q20-6 23 10Zm100-47q4-11 21-9c5-23 37-28 48-5q23-5 32 14Z" />
        </g>
        <g className="max-lg:translate-y-[94px]">
          <path fill="#fff2bd" d="M416 81a34 34 0 1 0 38 47 36 36 0 0 1-38-47" />
          <path fill="#fff9d6" d="m352 94 3 10 9 3-9 3-3 10-3-10-9-3 9-3zm122 37 2 6 6 2-6 2-2 6-2-6-6-2 6-2z" />
        </g>
        <path fill="#fffdeb" d="M336 193q2-13 26-11 9-20 30-5 26-1 27 16Zm99-18q3-10 19-9 9-20 28-6 17-2 23 15Z" opacity=".45" className="max-lg:hidden" />
        <path stroke="#fff9cd" strokeWidth="4" d="M341 67h.2M390 97h.2M469 109h.2M378 140h.2M504 163h.2M365 162h.2" className="max-lg:hidden" />
        <path stroke="#fff9cd" strokeWidth="4" d="M332 214h.2m43-13h.2m134 20h.2" />
        <path fill="#91ccae" d="M55 292V211h25v-25h18v60h32v-39h21v-20h18v46h101v-34h19v93Z" className="max-lg:translate-y-[53px]" />
        <path fill="#45848a" d="M311 307V243h17v-14h17v31h30v-25h16v-9h27v38h26v-45h13v-14h16v45h24v-35h48v92Z" className="max-lg:translate-y-[31px]" />
      </g>
      <path d="M202 74q8 0 12 8 4-8 13-8m8-11q5 0 8 5 3-5 8-5" className="max-lg:translate-x-[73px] max-lg:translate-y-[126px] max-lg:scale-[.8]" />
      {/* Water tank with a standing seam roof and a tiny service ladder. */}
      <g transform="translate(214 251)">
        <g className="max-lg:scale-[.7]">
          <path d="M-24 0v-44M24 0v-44m-48 8L24-1m-48 0 48-35M-30-34h60" strokeWidth="4" />
          <path fill="#f3b675" d="M-30-95h60v54q-30 8-60 0Z" />
          <path fill="#bc7758" stroke="none" d="M12-93h16v51l-16 2Z" />
          <path d="M-21-86v39m11-39v40M1-86v40m11-40v39m9-39v39" stroke="#854c39" strokeWidth="1.5" />
          <path fill="#418471" d="m-36-92 36-22 36 22q-36 8-72 0Z" />
          <path d="M-30-75q30 6 60 0m-60 22q30 6 60 0m9-42V0m10 0v-95m-10 13h10m-10 14h10m-10 14h10m-10 14h10m-10 14h10m-10 14h10" strokeWidth="2" />
        </g>
      </g>
      <g strokeWidth="2.5">
        <path fill="#ffe3b3" d="M149 251h141v102H149z" />
        <path fill="#e1a271" d="M256 251h33v102h-33z" />
        <path fill="#67cba3" d="M54 269h122v83H54z" />
        <path fill="#419685" d="M311 274h92v79h-92z" />
        <path fill="#286868" d="M404 258h142v95H404z" />
        <path d="M145 251h146m-237 18h127m129 5h98m-8-16h146" strokeWidth="6" />
        <path strokeWidth="11" strokeLinecap="butt" d="M193 266v21m24-21v21m24-21v21m31-21v21m-79 12v21m24-21v21m24-21v21m31-21v21M143 283v19m16-19v19m-16 13v18m16-18v18M329 289v20m23-20v20m23-20v20m51-32v21m51-21v21m25-21v21m24-21v21" />
        <path fill={sun} d="M443 275h17v25h-17z" />
        <path d="M443 285h17m-20 16h23M54 320h235m22 7h235" />
      </g>
      <path fill="#dcf9e9" d="M54 341h492v25H54z" />
      <path d="M54 350h492" stroke="white" strokeWidth="5" />
      <path fill="#fbefd1" d="M35 363h530l29 74H6z" />
      <path fill="#daeadd" stroke="none" d="M286 365h278l27 70H348Z" />
      <path fill="#a0e1c8" d="M6 437h588v19H6z" />
      <path fill="#cdf4dc" d="M32 456h536v13H32z" />
      <path d="M13 443h574" stroke="#f3fff5" />
      {cutting}
      <g transform="translate(135 233) scale(1.04)">{connected}</g>
    </svg>
  );
}

// The cream lead goes to the wall. Keep the yellow lead between the two
// devices in the same place as in the window, even when seen up close.
const powerCord = "M74 46V52 C74 78 128 49 128 84 V105";
const plugIn = (
  <g>
    <rect x="47" y="10" width="55" height="67" rx="8" fill="#e3f7eb" />
    <circle cx="74" cy="43" r="20" fill="white" />
    <path d={powerCord} strokeWidth="11" />
    <path d={powerCord} strokeWidth="5" stroke="#fff7de" />
    <rect x="62" y="32" width="25" height="21" rx="6" fill="white" />
    <path d="M73 38v8m6-8v8" strokeWidth="2" />
    <path d="M163 113h41m-14-13 14 13-14 13" strokeWidth="5" />
    <path stroke="#37896d" strokeWidth="6" d="M277 34q37-34 74 0m-63 12q26-24 52 0m-40 12q14-13 28 0m-14 9v1" />
    <g transform="translate(9 7) scale(.96)">{connected}</g>
  </g>
);

const checks = (
  <g>
    <path d="M65 95a134 80 0 0 1 270 0" strokeDasharray="3 10" stroke="#48947e" />
    <circle cx="64" cy="95" r="30" fill={sun} />
    <path d="M64 49v7m0 78v7m-46-46h7m78 0h7M31 62l6 6m54 54 6 6m-66 0 6-6m54-54 6-6" />
    <path fill="#286868" d="M330 59a37 37 0 1 0 38 47 36 36 0 0 1-38-47Z" />
    <path fill={sun} d="m359 45 4 14 12 4-12 4-4 14-4-14-12-4 12-4Z" />
    <circle cx="200" cy="80" r="66" fill={mint} />
    <circle cx="200" cy="80" r="55" fill="#fffef5" />
    <path d="M200 33v6m-47 41h6m82 0h6m-80-33 4 4m58 0 4-4" />
    <path d="M200 46v34l27-15" strokeWidth="6" />
    <circle cx="200" cy="80" r="6" fill={sun} />
    <ellipse cx="195" cy="175" rx="102" ry="9" stroke="none" fill="#96d7be" />
    <g transform="translate(126 7)">{box}</g>
  </g>
);

const proof = (
  <g>
    <ellipse cx="201" cy="178" rx="133" ry="9" fill="#96d7be" stroke="none" />
    {/* The report on the phone and its paper copy have the same profile. */}
    <g transform="rotate(8 249 100)">
      <path fill="#fff8dc" d="M181 31h103l29 29v105H181Z" />
      <path fill={sun} d="M284 31v29h29Z" />
      <path d="M208 57h51m-51 12h33m-33 62h81m-81 12h64" />
      <path fill="#99e3bd" d="M210 116V86l20 5 14-8 13 23 14-15 20 3v22Z" />
    </g>
    <g transform="rotate(-7 145 100)">
      <rect x="93" y="12" width="106" height="171" rx="17" fill={ink} />
      <rect x="99" y="18" width="94" height="158" rx="12" fill="white" />
      <path d="M133 26h26m-25 141h24" strokeWidth="5" />
      <path fill={mint} d="M111 116V78l17 5 13-8 12 23 12-15 16 3v30Z" />
      <path d="M112 50h45m-45 11h25m-25 70h68m-68 13h46" />
    </g>
    <path d="m62 46 10 11M42 78l17 2m261-53-8 10m28 10-13 4" strokeWidth="5" />
  </g>
);

export function StepArt({ step }: { step: string }) {
  const scene = step === "plugIn" ? plugIn : step === "checks" ? checks : step === "proof" ? proof : null;
  if (!scene) return null;
  return (
    <svg aria-hidden="true" viewBox="0 0 400 200" className="block h-auto w-full" {...pen}>
      <path fill="#e1f6eb" stroke="none" d="M26 165C8 74 115 22 194 41c61 15 89-21 146 20q52 37 32 104Z" />
      {scene}
    </svg>
  );
}

export function LitWindow() {
  return (
    <svg aria-hidden="true" viewBox="0 0 72 72" width="72" height="72" {...pen}>
      <path fill={mint} d="M11 62V29a25 25 0 0 1 50 0v33Z" />
      <path fill={sun} d="M17 59V29a19 19 0 0 1 38 0v30Z" />
      <path d="M36 10v47M17 31h38" />
      <path fill="#219569" d="M44 54q-12 0-11-11 10-2 11 11 0-14 10-16 2 12-10 16Z" />
      <path fill="#fff4d6" d="M37 52h14l-2 10H39zM6 61h60v7H6z" />
    </svg>
  );
}
