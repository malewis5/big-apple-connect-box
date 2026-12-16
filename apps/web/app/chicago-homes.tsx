// One lit window for each of the 88 participating households. The skyline
// illustrates the size of the study, not the locations of individual homes.
const buildings = [
  { x: 24, floors: 5, color: "#286b5e" },
  { x: 108, floors: 7, color: "#094c40" },
  { x: 192, floors: 4, color: "#307e72" },
  { x: 276, floors: 6, color: "#17564d" },
];

export function ChicagoHomes() {
  return (
    <svg aria-hidden="true" viewBox="0 0 384 196" className="block w-full" fill="none" stroke="#073f35" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round">
      <circle cx="238" cy="72" r="39" fill="#ffd583" stroke="none" />
      <path fill="#fffdf7" stroke="none" d="M185 76q5-12 19-9c6-18 29-17 36-1q16-3 21 10Z" />
      <path d="M39 45q7-1 11 6 4-7 11-6m5-13q5 0 8 5 3-5 8-5" />
      <path d="M130 40V23h28v17m-20-17V8m12 15V14m144 44V42h18v16m10 0V35h10v23" fill="#72deb1" />
      <path fill="#72deb1" d="M12 182c-15-9-8-25 5-25-3-21 16-26 27-10v35Zm360 0c14-9 8-25-3-24 3-20-18-30-25-11v35Z" />
      {buildings.map(({ x, floors, color }) => {
        const roof = 164 - floors * 18;
        return (
          <g key={x} transform={`translate(${x} ${roof})`}>
            <path fill={color} d={`M0 0h84v${182 - roof}H0Z`} />
            <rect x="-3" y="-4" width="90" height="8" rx="2" fill="#72deb1" />
            {Array.from({ length: floors }, (_, row) => (
              <g key={row} transform={`translate(10 ${12 + row * 18})`} stroke="none">
                <path fill="#fff5cf" d="M0 0h10v12H0zM36 0h10v12H36z" />
                <path fill="#ffd583" d="M18 0h10v12H18zM54 0h10v12H54z" />
              </g>
            ))}
          </g>
        );
      })}
      <path d="M6 182h372m-330 8h47m209 0h31" />
    </svg>
  );
}
