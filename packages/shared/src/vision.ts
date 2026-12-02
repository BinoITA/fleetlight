// Vision model name patterns, shared by the agent's running-model projection
// (backends/models.ts) and disk scanner (backends/scanner.ts) so a model gets
// the same text/vision type whether it's seen on disk or serving. /vl/ is
// anchored on word-ish boundaries so it doesn't accidentally match "vllm",
// "openvla", "servlet", etc — historical bug that tagged text-only vllm-served
// models as vision.
export const VISION_NAME_PATTERNS = [
  /(^|[^a-z0-9])vl(?=[^a-z0-9]|$)/i,
  /vision/i, /ocr/i, /visual/i, /image/i,
  /llava/i, /bakllava/i, /moondream/i, /cogvlm/i,
  /minicpm-?[ov]/i, /minicpm.*multimodal/i,
  /owlv2/i, /siglip/i, /clip(?!-text)/i,
  /flux/i, /stable-diffusion/i, /dall/i,
  /pdf-extract/i, /donut/i,
];

export function isVisionModelName(name: string): boolean {
  return VISION_NAME_PATTERNS.some(p => p.test(name));
}
