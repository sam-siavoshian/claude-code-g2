declare module 'upng-js' {
  interface Image {
    width: number
    height: number
    depth: number
    ctype: number
  }
  const UPNG: {
    encode(frames: ArrayBuffer[], width: number, height: number, colors: number): ArrayBuffer
    decode(png: ArrayBuffer): Image
    toRGBA8(image: Image): ArrayBuffer[]
  }
  export default UPNG
}
