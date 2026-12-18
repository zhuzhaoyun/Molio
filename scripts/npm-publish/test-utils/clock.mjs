// 测试用虚拟时钟：sleep 直接拨快表，测试不真等。
export function virtualClock() {
  let elapsed = 0;
  return {
    now: () => elapsed,
    sleep: async (ms) => {
      elapsed += ms;
    },
  };
}
