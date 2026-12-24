// A completely full disk (from the med-4kmt.1 runs' db-loss-full.mjs). `df` calls room free that no app gets:
// ext4 keeps 16 MB, and Android more that only root can write. So a big file takes most of it, and the app's own
// user writes the rest until a write is refused. The adb shell is root and keeps its reserve: it can still write.
const FILL = '/data/local/tmp/qa-full';

export function makeDisk({ shell, pkg }) {
  const REST = `/data/data/${pkg}/qa-rest`;
  const as = (cmd) => shell(`run-as ${pkg} sh -c '${cmd}'`);
  /** Written behind REST by the app's user until refused: also takes back what Android freed meanwhile. */
  const topUp = async () => {
    const end = await as(`dd if=/dev/zero bs=4096 2>&1 >> ${REST}; sync; dd if=/dev/zero bs=4096 2>&1 >> ${REST}; true`);
    if (!/No space left/.test(end)) throw new Error(`the disk is not full: ${end}`);
  };
  return {
    topUp,
    async fill() {
      await shell(`rm -f ${REST} ${FILL}; sync`);
      // Worked out here: the device's shell counts in 32 bits.
      const [blocks, size] = (await as('stat -f -c "%a %S" .')).trim().split(/\s+/).map(Number);
      await shell(`fallocate -l ${blocks * size - 96 * 1024 * 1024} ${FILL}`);
      await as(`dd if=/dev/zero of=${REST} bs=4096 2>&1; sync; true`);
      await topUp();
    },
    room: () => shell(`rm -f ${FILL} ${REST}; sync`),
  };
}
