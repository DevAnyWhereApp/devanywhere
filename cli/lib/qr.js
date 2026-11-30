/** QR 终端渲染（C 端旅程的配对码）：vendored qrcode-terminal（Apache-2.0，见 vendor 目录 LICENSE，
 *  上游 https://github.com/gtanner/qrcode-terminal v0.12.0）——零 dependencies 纪律的唯一例外形态：
 *  源码入仓（.cjs），不进 package.json dependencies。
 */

import qrcode from '../vendor/qrcode-terminal/main.cjs';

/** 生成终端 QR 文本（small 模式，回调式上游 API 包成 Promise）。 */
export function qrToText(input) {
  return new Promise((resolve, reject) => {
    try {
      qrcode.generate(input, { small: true }, (text) => resolve(text));
    } catch (e) {
      reject(e);
    }
  });
}
