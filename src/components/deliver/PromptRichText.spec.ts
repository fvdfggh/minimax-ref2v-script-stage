import { describe, expect, it } from 'vitest'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import PromptRichText from './PromptRichText.vue'

type Pic = { url: string | null; name: string }

async function render(
  text: string,
  pictures: Map<number, Pic> = new Map(),
  subjects: Map<number, Pic> = new Map()
) {
  const app = createSSRApp(PromptRichText, { text, pictures, subjects })
  return renderToString(app)
}

describe('交付字段渲染视图', () => {
  it('<Picture N> 画成缩略图，并把编号写进 title', async () => {
    const html = await render(
      '<Subject 1> is Chuci in <Picture 1>, dark coat.',
      new Map([[1, { url: '/api/assets/Picture1.png', name: '楚辞' }]]),
      new Map([[1, { url: '/api/assets/Picture1.png', name: 'Chuci' }]])
    )
    expect(html).toContain('prt-pic is-clickable')
    expect(html).toContain('src="/api/assets/Picture1.png"')
    expect(html).toContain('P1 ·')
    expect(html).toContain('点击预览')
    expect(html).toContain('in ')
  })

  it('没有图的编号退成 P N 徽标，信息不丢，且仍可点开预览', async () => {
    const html = await render('<Picture 9> 只借画面')
    expect(html).toContain('prt-badge is-clickable')
    expect(html).toContain('P9')
    expect(html).toContain('点击预览')
    expect(html).not.toContain('prt-pic')
  })

  it('台词行：左边说话人头像，右边台词本体，不把 <d> 锚点漏给人看', async () => {
    const html = await render(
      '[Shot 2] At 00:01.500, Only Chuci is in frame. <Subject 1> (S1) says: <d>[Chinese] 我不信。</d>',
      new Map(),
      new Map([[1, { url: '/api/assets/Picture1.png', name: 'Chuci' }]])
    )
    expect(html).toContain('class="prt-dlg"')
    expect(html).toContain('prt-ava is-clickable')
    expect(html).toContain('点击预览参考图')
    expect(html).toContain('src="/api/assets/Picture1.png"')
    expect(html).toContain('Chuci')
    expect(html).toContain('我不信。')
    expect(html).toContain('[Shot 2] At 00:01.500')
    expect(html).not.toContain('&lt;d&gt;')
    expect(html).not.toContain('says:')
  })

  it('说话人没有头像时用名字首字占位', async () => {
    const html = await render('<Subject 2> says: <d>[Chinese] 走吧。</d>', new Map(), new Map([[2, { url: null, name: '旁白' }]]))
    expect(html).toContain('prt-ava-txt')
    expect(html).toContain('prt-ava is-clickable')
    expect(html).toContain('旁')
  })

  it('普通段落原样显示（不拆锚点、不丢字）', async () => {
    const html = await render('镜头缓缓推近，只剩风声。')
    expect(html).toContain('镜头缓缓推近，只剩风声。')
  })
})
