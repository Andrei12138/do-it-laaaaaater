export function coverPreview(url: string) {
  return /^\/api\/blog\/media\/[^/?#]+$/.test(url) ? url + '?variant=thumb' : url
}
