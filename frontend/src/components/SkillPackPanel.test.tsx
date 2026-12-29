// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SkillPackPanel from './SkillPackPanel'
import * as skillPackApi from '../api/skillPack'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

vi.mock('../api/skillPack', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/skillPack')>()
  return {
    ...actual,
    listSkillPacks: vi.fn(),
    getSkillPackStatus: vi.fn(),
    installSkillPack: vi.fn(),
    updateSkillPack: vi.fn(),
    uninstallSkillPack: vi.fn(),
  }
})

const MOCK_PACKS: skillPackApi.SkillPackInstalled[] = [
  {
    pack_name: 'image-gen',
    pack_dir: 'D:/data/skills/image-gen',
    managed_by_liuruyan: false,
    installed_at: null,
    plugin_name: 'image-gen',
    plugin_description: 'wensheng tu / tushengtu skill',
  },
  {
    pack_name: 'reverse-skill',
    pack_dir: 'D:/data/skills/reverse-skill',
    managed_by_liuruyan: true,
    installed_version: '1.0.1',
    installed_at: 1776182827,
    source: { source: 'github', repo: 'zhaoxuya520/reverse-skill' },
    has_venv: true,
    plugin_name: 'reverse-skill',
    plugin_description: '逆向工程/授权渗透测试/安全研究技能路由包 (reverse-skill)',
  },
]

describe('SkillPackPanel', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.mocked(skillPackApi.listSkillPacks).mockResolvedValue(MOCK_PACKS)
    vi.mocked(skillPackApi.getSkillPackStatus).mockResolvedValue({
      pack_name: 'reverse-skill',
      pack_dir: 'D:/data/skills/reverse-skill',
      is_git_repo: true,
      venv_python: 'D:/data/skills/reverse-skill/.venv/Scripts/python.exe',
      manifest: {},
      meta: null,
      skills: [
        {
          name: 'binary-triage',
          fully_qualified: 'reverse-skill__binary-triage',
          path: 'D:/data/skills/reverse-skill/skills/binary-triage/SKILL.md',
        },
      ],
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    vi.clearAllMocks()
  })

  it('renders workbench, featured spotlight, and installed packs without empty timestamps', async () => {
    await act(async () => {
      root.render(<SkillPackPanel />)
    })

    expect(container.textContent).toContain('插件包市场')
    expect(container.textContent).toContain('网文创作系统')
    expect(container.textContent).toContain('image-gen')
    expect(container.textContent).toContain('reverse-skill')
    expect(container.textContent).toContain('v1.0.1')
    expect(container.textContent).toContain('本地目录')
    expect(container.textContent).not.toContain('装于 —')
  })

  it('filters featured and installed packs with searchQuery', async () => {
    await act(async () => {
      root.render(<SkillPackPanel searchQuery="reverse" />)
    })

    expect(container.textContent).toContain('reverse-skill')
    expect(container.textContent).not.toContain('image-gen')
    expect(container.textContent).not.toContain('网文创作系统')
  })

  it('expands a pack card drawer and loads included skills on demand', async () => {
    await act(async () => {
      root.render(<SkillPackPanel />)
    })

    const detailButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.skp-drawer-trigger'),
    )
    expect(detailButtons).toHaveLength(2)

    await act(async () => {
      detailButtons[1].click()
    })

    expect(skillPackApi.getSkillPackStatus).toHaveBeenCalledWith('reverse-skill')
    expect(container.textContent).toContain('reverse-skill__binary-triage')
    expect(container.textContent).toContain('子 venv 就绪')
  })
})
