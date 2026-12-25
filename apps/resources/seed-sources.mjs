/**
 * Discovery-first seed ecosystem directory containing:
 * - Public GitHub skill repositories (general, frontend/UI, software engineering, mobile, defensive security)
 * - Skill discovery directories (indexes to follow to original repositories, NOT bulk-install targets)
 * - Package, framework, backend, database, mobile, AI, and defensive security GitHub repositories
 * - Authoritative official documentation portals & llms.txt endpoints
 *
 * Zero fabricated version numbers or compatibility claims — live source adapters & GitHub inspection
 * supply verified commit SHAs, versions, licenses, maintenance activity, and security evaluations.
 */

export const GITHUB_SKILL_REPOSITORIES = Object.freeze([
  // General-purpose agent skills
  { id: 'skillrepo:anthropics-skills', name: 'anthropics/skills', category: 'skill_repository', domain: 'ai_agents', repositoryUrl: 'https://github.com/anthropics/skills', owner: 'anthropics', tags: ['skills', 'general', 'official', 'anthropic'], description: 'Official Anthropic repository of reusable agent skills.' },
  { id: 'skillrepo:obra-superpowers', name: 'obra/superpowers', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/obra/superpowers', owner: 'obra', tags: ['skills', 'general', 'engineering', 'workflows'], description: 'General-purpose and software engineering agent skills and workflows.' },
  { id: 'skillrepo:jpeetz-agent-skills', name: 'JPeetz/agent-skills', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/JPeetz/agent-skills', owner: 'JPeetz', tags: ['skills', 'general'], description: 'Community collection of reusable agent skills.' },
  { id: 'skillrepo:ind4x-ai-agent-skills', name: 'ind4x/ai-agent-skills', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/ind4x/ai-agent-skills', owner: 'ind4x', tags: ['skills', 'general', 'ai'], description: 'AI agent skills collection.' },
  { id: 'skillrepo:mhrsdev-ai-agent-skills-library', name: 'mhrsdev/AI-Agent-Skills-Library', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/mhrsdev/AI-Agent-Skills-Library', owner: 'mhrsdev', tags: ['skills', 'general', 'library'], description: 'Library of reusable AI agent skills.' },
  { id: 'skillrepo:affaan-m-everything-claude-code', name: 'affaan-m/everything-claude-code', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/affaan-m/everything-claude-code', owner: 'affaan-m', tags: ['skills', 'general', 'claude-code', 'workflows'], description: 'Broad collection of coding agent skills and workflows.' },
  { id: 'skillrepo:sickn33-agentic-awesome-skills', name: 'sickn33/agentic-awesome-skills', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/sickn33/agentic-awesome-skills', owner: 'sickn33', tags: ['skills', 'general', 'agentic'], description: 'Curated agentic skills repository.' },
  { id: 'skillrepo:alfarius42-awesome-agent-skills', name: 'alfarius42/awesome-agent-skills', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/alfarius42/awesome-agent-skills', owner: 'alfarius42', tags: ['skills', 'general', 'awesome'], description: 'Awesome list and skills collection for agents.' },
  { id: 'skillrepo:junminhong-awesome-agent-skills', name: 'junminhong/awesome-agent-skills', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/junminhong/awesome-agent-skills', owner: 'junminhong', tags: ['skills', 'general', 'awesome'], description: 'Community awesome agent skills repository.' },
  { id: 'skillrepo:saudeglobal-awesome-agent-skills2026', name: 'saudeglobal/awesome-agent-skills2026', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/saudeglobal/awesome-agent-skills2026', owner: 'saudeglobal', tags: ['skills', 'general', 'awesome'], description: 'Agent skills repository for 2026 workflows.' },

  // Frontend, UI/UX and design skills
  { id: 'skillrepo:vercel-labs-agent-skills', name: 'vercel-labs/agent-skills', category: 'skill_repository', domain: 'frontend', repositoryUrl: 'https://github.com/vercel-labs/agent-skills', owner: 'vercel-labs', tags: ['skills', 'frontend', 'react', 'nextjs', 'vercel', 'official'], description: 'Official Vercel Labs agent skills for frontend and web engineering.' },
  { id: 'skillrepo:nextlevelbuilder-ui-ux-pro-max-skill', name: 'nextlevelbuilder/ui-ux-pro-max-skill', category: 'skill_repository', domain: 'styling', repositoryUrl: 'https://github.com/nextlevelbuilder/ui-ux-pro-max-skill', owner: 'nextlevelbuilder', tags: ['skills', 'frontend', 'ui', 'ux', 'design'], description: 'UI/UX design engineering skill collection.' },
  { id: 'skillrepo:ibelick-ui-skills', name: 'ibelick/ui-skills', category: 'skill_repository', domain: 'styling', repositoryUrl: 'https://github.com/ibelick/ui-skills', owner: 'ibelick', tags: ['skills', 'frontend', 'ui', 'design', 'motion'], description: 'UI craft and design engineering skills.' },
  { id: 'skillrepo:danielteles-awesome-agent-skills', name: 'danielteles/awesome-agent-skills', category: 'skill_repository', domain: 'frontend', repositoryUrl: 'https://github.com/danielteles/awesome-agent-skills', owner: 'danielteles', tags: ['skills', 'frontend', 'ui', 'awesome'], description: 'Curated frontend and agent skills repository.' },
  { id: 'skillrepo:finfin-awesome-frontend-skills', name: 'finfin/awesome-frontend-skills', category: 'skill_repository', domain: 'frontend', repositoryUrl: 'https://github.com/finfin/awesome-frontend-skills', owner: 'finfin', tags: ['skills', 'frontend', 'ui', 'awesome'], description: 'Frontend-focused agent skills collection.' },
  { id: 'skillrepo:ehmo-platform-design-skills', name: 'ehmo/platform-design-skills', category: 'skill_repository', domain: 'styling', repositoryUrl: 'https://github.com/ehmo/platform-design-skills', owner: 'ehmo', tags: ['skills', 'design', 'ui', 'platform'], description: 'Platform design guideline skills for web and mobile.' },

  // Software engineering and coding skills
  { id: 'skillrepo:mattpocock-skills', name: 'mattpocock/skills', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/mattpocock/skills', owner: 'mattpocock', tags: ['skills', 'engineering', 'typescript', 'coding'], description: 'Software engineering and TypeScript workflow skills.' },
  { id: 'skillrepo:addyosmani-agent-skills', name: 'addyosmani/agent-skills', category: 'skill_repository', domain: 'performance', repositoryUrl: 'https://github.com/addyosmani/agent-skills', owner: 'addyosmani', tags: ['skills', 'engineering', 'performance', 'web', 'coding'], description: 'Engineering quality, architecture, and web performance skills.' },
  { id: 'skillrepo:fvadicamo-dev-agent-skills', name: 'fvadicamo/dev-agent-skills', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/fvadicamo/dev-agent-skills', owner: 'fvadicamo', tags: ['skills', 'engineering', 'coding', 'dev'], description: 'Developer workflow skills for coding agents.' },
  { id: 'skillrepo:smebrahimi-agent-skills', name: 'smebrahimi/agent-skills', category: 'skill_repository', domain: 'general', repositoryUrl: 'https://github.com/smebrahimi/agent-skills', owner: 'smebrahimi', tags: ['skills', 'engineering', 'coding'], description: 'Software development agent skills.' },

  // Mobile development skills
  { id: 'skillrepo:expo-skills', name: 'expo/skills', category: 'skill_repository', domain: 'cross_platform', repositoryUrl: 'https://github.com/expo/skills', owner: 'expo', tags: ['skills', 'mobile', 'expo', 'react-native', 'official'], description: 'Official Expo skills for mobile app development.' },
  { id: 'skillrepo:conorluddy-ios-simulator-skill', name: 'conorluddy/ios-simulator-skill', category: 'skill_repository', domain: 'cross_platform', repositoryUrl: 'https://github.com/conorluddy/ios-simulator-skill', owner: 'conorluddy', tags: ['skills', 'mobile', 'ios', 'simulator'], description: 'iOS simulator workflow skill.' },
  { id: 'skillrepo:ramzesenok-ios-accessibility-audit-skill', name: 'ramzesenok/iOS-Accessibility-Audit-Skill', category: 'skill_repository', domain: 'accessibility', repositoryUrl: 'https://github.com/ramzesenok/iOS-Accessibility-Audit-Skill', owner: 'ramzesenok', tags: ['skills', 'mobile', 'ios', 'accessibility', 'audit'], description: 'iOS accessibility audit skill.' },

  // Cybersecurity and secure development skills (defensive only)
  { id: 'skillrepo:trailofbits-skills', name: 'trailofbits/skills', category: 'skill_repository', domain: 'security', repositoryUrl: 'https://github.com/trailofbits/skills', owner: 'trailofbits', tags: ['skills', 'security', 'defensive', 'audit', 'code-review'], description: 'Trail of Bits defensive security auditing and secure engineering skills.' },
  { id: 'skillrepo:mukul975-anthropic-cybersecurity-skills', name: 'mukul975/Anthropic-Cybersecurity-Skills', category: 'skill_repository', domain: 'security', repositoryUrl: 'https://github.com/mukul975/Anthropic-Cybersecurity-Skills', owner: 'mukul975', tags: ['skills', 'security', 'defensive', 'cybersecurity'], description: 'Cybersecurity analysis and defensive skill collection (evaluate strictly for defensive use).' }
]);

export const SKILL_DIRECTORIES = Object.freeze([
  { id: 'skilldir:skills-sh', name: 'skills.sh', category: 'skill_directory', domain: 'ai_agents', officialUrl: 'https://skills.sh/', repositoryUrl: 'https://github.com/vercel-labs/skills', tags: ['directory', 'skills', 'vercel', 'index'], description: 'Public skill discovery directory and CLI ecosystem — follow entries to original repositories.' },
  { id: 'skilldir:officialskills-sh', name: 'officialskills.sh', category: 'skill_directory', domain: 'ai_agents', officialUrl: 'https://officialskills.sh/', tags: ['directory', 'skills', 'official', 'index'], description: 'Official vendor-maintained skill directory — follow entries to original repositories.' },
  { id: 'skilldir:jqueryscript-awesome-agent-skills', name: 'jqueryscript/awesome-agent-skills', category: 'skill_directory', domain: 'ai_agents', repositoryUrl: 'https://github.com/jqueryscript/awesome-agent-skills', owner: 'jqueryscript', tags: ['directory', 'skills', 'awesome', 'index'], description: 'Index repository linking to original agent skill repositories.' },
  { id: 'skilldir:thirtysix-awesome-agent-skills', name: 'thirtysix/awesome-agent-skills', category: 'skill_directory', domain: 'ai_agents', repositoryUrl: 'https://github.com/thirtysix/awesome-agent-skills', owner: 'thirtysix', tags: ['directory', 'skills', 'awesome', 'index'], description: 'Index repository linking to original agent skill repositories.' },
  { id: 'skilldir:vawe-hq-awesome-agent-skills-directories', name: 'vawe-hq/awesome-agent-skills-directories', category: 'skill_directory', domain: 'ai_agents', repositoryUrl: 'https://github.com/vawe-hq/awesome-agent-skills-directories', owner: 'vawe-hq', tags: ['directory', 'skills', 'awesome', 'index'], description: 'Meta-directory of agent skill directories — follow entries to source repos.' }
]);

export const AUTHORITATIVE_DOCS = Object.freeze([
  { id: 'docs:mdn', name: 'MDN Web Docs', category: 'documentation', domain: 'frontend', officialUrl: 'https://developer.mozilla.org/', docsUrl: 'https://developer.mozilla.org/', tags: ['docs', 'html', 'css', 'javascript', 'web'] },
  { id: 'docs:react', name: 'React Docs', category: 'documentation', domain: 'frontend', officialUrl: 'https://react.dev/', docsUrl: 'https://react.dev/', tags: ['docs', 'react', 'frontend'] },
  { id: 'docs:nextjs', name: 'Next.js Docs', category: 'documentation', domain: 'frontend', officialUrl: 'https://nextjs.org/docs', docsUrl: 'https://nextjs.org/docs', llmsTxtUrl: 'https://nextjs.org/docs/llms.txt', tags: ['docs', 'nextjs', 'ssr'] },
  { id: 'docs:tailwindcss', name: 'Tailwind CSS Docs', category: 'documentation', domain: 'styling', officialUrl: 'https://tailwindcss.com/docs', docsUrl: 'https://tailwindcss.com/docs', tags: ['docs', 'tailwind', 'css'] },
  { id: 'docs:threejs', name: 'Three.js Docs', category: 'documentation', domain: 'animation_3d', officialUrl: 'https://threejs.org/docs/', docsUrl: 'https://threejs.org/docs/', tags: ['docs', 'threejs', 'webgl', '3d'] },
  { id: 'docs:expo', name: 'Expo Docs', category: 'documentation', domain: 'cross_platform', officialUrl: 'https://docs.expo.dev/', docsUrl: 'https://docs.expo.dev/', llmsTxtUrl: 'https://docs.expo.dev/llms.txt', tags: ['docs', 'expo', 'mobile'] },
  { id: 'docs:android', name: 'Android Developers', category: 'documentation', domain: 'android', officialUrl: 'https://developer.android.com/', docsUrl: 'https://developer.android.com/', tags: ['docs', 'android', 'kotlin', 'compose'] },
  { id: 'docs:kotlin', name: 'Kotlin Docs', category: 'documentation', domain: 'android', officialUrl: 'https://kotlinlang.org/docs/', docsUrl: 'https://kotlinlang.org/docs/', tags: ['docs', 'kotlin', 'jvm', 'android'] },
  { id: 'docs:nodejs', name: 'Node.js Docs', category: 'documentation', domain: 'backend', officialUrl: 'https://nodejs.org/docs/', docsUrl: 'https://nodejs.org/docs/', tags: ['docs', 'nodejs', 'backend'] },
  { id: 'docs:postgresql', name: 'PostgreSQL Docs', category: 'documentation', domain: 'database', officialUrl: 'https://www.postgresql.org/docs/', docsUrl: 'https://www.postgresql.org/docs/', tags: ['docs', 'postgresql', 'sql', 'database'] },
  { id: 'docs:drizzle', name: 'Drizzle ORM Docs', category: 'documentation', domain: 'database', officialUrl: 'https://orm.drizzle.team/docs/overview', docsUrl: 'https://orm.drizzle.team/docs/overview', llmsTxtUrl: 'https://orm.drizzle.team/llms.txt', tags: ['docs', 'drizzle', 'orm', 'sql'] },
  { id: 'docs:docker', name: 'Docker Docs', category: 'documentation', domain: 'devops', officialUrl: 'https://docs.docker.com/', docsUrl: 'https://docs.docker.com/', tags: ['docs', 'docker', 'containers', 'devops'] },
  { id: 'docs:owasp', name: 'OWASP Foundation & Cheat Sheets', category: 'documentation', domain: 'security', officialUrl: 'https://owasp.org/', docsUrl: 'https://cheatsheetseries.owasp.org', repositoryUrl: 'https://github.com/OWASP/CheatSheetSeries', tags: ['docs', 'owasp', 'security', 'defensive'] },
  { id: 'docs:mcp', name: 'Model Context Protocol Docs', category: 'documentation', domain: 'ai_agents', officialUrl: 'https://modelcontextprotocol.io/', docsUrl: 'https://modelcontextprotocol.io/', llmsTxtUrl: 'https://modelcontextprotocol.io/llms.txt', tags: ['docs', 'mcp', 'agents'] },
  { id: 'docs:ai-sdk', name: 'Vercel AI SDK Docs', category: 'documentation', domain: 'ai_agents', officialUrl: 'https://ai-sdk.dev/', docsUrl: 'https://ai-sdk.dev/', llmsTxtUrl: 'https://ai-sdk.dev/llms.txt', tags: ['docs', 'ai-sdk', 'vercel', 'agents'] }
]);

export const SEED_ECOSYSTEM_DIRECTORY = Object.freeze([
  // Dynamic Skill Repositories & Discovery Directories
  ...GITHUB_SKILL_REPOSITORIES,
  ...SKILL_DIRECTORIES,

  // Authoritative Documentation Portals
  ...AUTHORITATIVE_DOCS,

  // Frontend Frameworks & UI Libraries (with authoritative GitHub repos)
  { id: 'fw:react', name: 'React', category: 'framework', domain: 'frontend', ecosystem: 'npm', packageName: 'react', officialUrl: 'https://react.dev', docsUrl: 'https://react.dev/', repositoryUrl: 'https://github.com/facebook/react', tags: ['frontend', 'ui', 'components'] },
  { id: 'fw:nextjs', name: 'Next.js', category: 'framework', domain: 'frontend', ecosystem: 'npm', packageName: 'next', officialUrl: 'https://nextjs.org', docsUrl: 'https://nextjs.org/docs', llmsTxtUrl: 'https://nextjs.org/docs/llms.txt', repositoryUrl: 'https://github.com/vercel/next.js', tags: ['frontend', 'ssr', 'react', 'fullstack'] },
  { id: 'fw:vite', name: 'Vite', category: 'tool', domain: 'frontend', ecosystem: 'npm', packageName: 'vite', officialUrl: 'https://vite.dev', docsUrl: 'https://vite.dev/guide/', llmsTxtUrl: 'https://vite.dev/llms.txt', repositoryUrl: 'https://github.com/vitejs/vite', tags: ['frontend', 'bundler', 'dev-server'] },
  { id: 'fw:vue', name: 'Vue', category: 'framework', domain: 'frontend', ecosystem: 'npm', packageName: 'vue', officialUrl: 'https://vuejs.org', repositoryUrl: 'https://github.com/vuejs/core', tags: ['frontend', 'ui'] },
  { id: 'fw:nuxt', name: 'Nuxt', category: 'framework', domain: 'frontend', ecosystem: 'npm', packageName: 'nuxt', officialUrl: 'https://nuxt.com', llmsTxtUrl: 'https://nuxt.com/llms.txt', repositoryUrl: 'https://github.com/nuxt/nuxt', tags: ['frontend', 'ssr', 'vue'] },
  { id: 'fw:svelte', name: 'Svelte', category: 'framework', domain: 'frontend', ecosystem: 'npm', packageName: 'svelte', officialUrl: 'https://svelte.dev', llmsTxtUrl: 'https://svelte.dev/llms.txt', repositoryUrl: 'https://github.com/sveltejs/svelte', tags: ['frontend', 'compiler', 'ui'] },
  { id: 'fw:sveltekit', name: 'SvelteKit', category: 'framework', domain: 'frontend', ecosystem: 'npm', packageName: '@sveltejs/kit', officialUrl: 'https://svelte.dev/docs/kit', repositoryUrl: 'https://github.com/sveltejs/kit', tags: ['frontend', 'ssr', 'svelte'] },
  { id: 'fw:angular', name: 'Angular', category: 'framework', domain: 'frontend', ecosystem: 'npm', packageName: '@angular/core', officialUrl: 'https://angular.dev', repositoryUrl: 'https://github.com/angular/angular', tags: ['frontend', 'enterprise'] },
  { id: 'fw:astro', name: 'Astro', category: 'framework', domain: 'frontend', ecosystem: 'npm', packageName: 'astro', officialUrl: 'https://docs.astro.build', llmsTxtUrl: 'https://docs.astro.build/llms.txt', repositoryUrl: 'https://github.com/withastro/astro', tags: ['frontend', 'static', 'content'] },
  { id: 'fw:typescript', name: 'TypeScript', category: 'tool', domain: 'frontend', ecosystem: 'npm', packageName: 'typescript', officialUrl: 'https://www.typescriptlang.org', repositoryUrl: 'https://github.com/microsoft/TypeScript', tags: ['typing', 'frontend', 'backend'] },

  // Styling & Component Libraries
  { id: 'ui:tailwindcss', name: 'Tailwind CSS', category: 'package', domain: 'styling', ecosystem: 'npm', packageName: 'tailwindcss', officialUrl: 'https://tailwindcss.com', docsUrl: 'https://tailwindcss.com/docs', repositoryUrl: 'https://github.com/tailwindlabs/tailwindcss', tags: ['css', 'styling', 'responsive'] },
  { id: 'ui:shadcn', name: 'shadcn/ui', category: 'component_library', domain: 'styling', officialUrl: 'https://ui.shadcn.com', llmsTxtUrl: 'https://ui.shadcn.com/llms.txt', repositoryUrl: 'https://github.com/shadcn-ui/ui', tags: ['components', 'radix', 'tailwind', 'accessible'] },
  { id: 'ui:radix', name: 'Radix UI', category: 'component_library', domain: 'accessibility', ecosystem: 'npm', packageName: '@radix-ui/react-dialog', officialUrl: 'https://www.radix-ui.com', repositoryUrl: 'https://github.com/radix-ui/primitives', tags: ['headless', 'accessible', 'primitives'] },
  { id: 'ui:mui', name: 'Material UI', category: 'component_library', domain: 'styling', ecosystem: 'npm', packageName: '@mui/material', officialUrl: 'https://mui.com', repositoryUrl: 'https://github.com/mui/material-ui', tags: ['components', 'design-system'] },
  { id: 'ui:chakra', name: 'Chakra UI', category: 'component_library', domain: 'styling', ecosystem: 'npm', packageName: '@chakra-ui/react', officialUrl: 'https://chakra-ui.com', repositoryUrl: 'https://github.com/chakra-ui/chakra-ui', tags: ['components', 'accessible'] },
  { id: 'ui:antd', name: 'Ant Design', category: 'component_library', domain: 'styling', ecosystem: 'npm', packageName: 'antd', officialUrl: 'https://ant.design', repositoryUrl: 'https://github.com/ant-design/ant-design', tags: ['components', 'enterprise'] },
  { id: 'ui:daisyui', name: 'DaisyUI', category: 'component_library', domain: 'styling', ecosystem: 'npm', packageName: 'daisyui', officialUrl: 'https://daisyui.com', repositoryUrl: 'https://github.com/saadeghi/daisyui', tags: ['tailwind', 'themes', 'components'] },
  { id: 'ui:bootstrap', name: 'Bootstrap', category: 'component_library', domain: 'styling', ecosystem: 'npm', packageName: 'bootstrap', officialUrl: 'https://getbootstrap.com', repositoryUrl: 'https://github.com/twbs/bootstrap', tags: ['css', 'responsive'] },
  { id: 'ref:21st-dev', name: '21st.dev', category: 'reference', domain: 'styling', officialUrl: 'https://21st.dev', tags: ['components', 'react', 'inspiration', 'tailwind'] },
  { id: 'ref:aceternity', name: 'Aceternity UI', category: 'component_library', domain: 'styling', officialUrl: 'https://ui.aceternity.com', repositoryUrl: 'https://github.com/aceternity/ui', tags: ['components', 'motion', 'tailwind', 'react'] },
  { id: 'ref:magic-ui', name: 'Magic UI', category: 'component_library', domain: 'styling', officialUrl: 'https://magicui.design', llmsTxtUrl: 'https://magicui.design/llms.txt', repositoryUrl: 'https://github.com/magicuidesign/magicui', tags: ['components', 'animation', 'tailwind'] },
  { id: 'ref:react-bits', name: 'React Bits', category: 'component_library', domain: 'styling', officialUrl: 'https://reactbits.dev', repositoryUrl: 'https://github.com/DavidHDev/react-bits', tags: ['components', 'interactive', 'react'] },
  { id: 'ref:uiverse', name: 'Uiverse', category: 'reference', domain: 'styling', officialUrl: 'https://uiverse.io', tags: ['css', 'components', 'inspiration'] },
  { id: 'ref:cult-ui', name: 'Cult UI', category: 'component_library', domain: 'styling', officialUrl: 'https://www.cult-ui.com', tags: ['components', 'shadcn', 'motion'] },

  // Animation, 2D/3D & Supporting UI Tools
  { id: 'anim:motion', name: 'Motion', category: 'package', domain: 'animation_3d', ecosystem: 'npm', packageName: 'motion', officialUrl: 'https://motion.dev', repositoryUrl: 'https://github.com/motiondivision/motion', tags: ['animation', 'react', 'transitions', 'framer-motion'] },
  { id: 'anim:gsap', name: 'GSAP', category: 'package', domain: 'animation_3d', ecosystem: 'npm', packageName: 'gsap', officialUrl: 'https://gsap.com', repositoryUrl: 'https://github.com/greensock/GSAP', tags: ['animation', 'timeline', 'scroll'] },
  { id: 'anim:three', name: 'Three.js', category: 'package', domain: 'animation_3d', ecosystem: 'npm', packageName: 'three', officialUrl: 'https://threejs.org', docsUrl: 'https://threejs.org/docs/', repositoryUrl: 'https://github.com/mrdoob/three.js', tags: ['3d', 'webgl', 'canvas'] },
  { id: 'anim:r3f', name: 'React Three Fiber', category: 'package', domain: 'animation_3d', ecosystem: 'npm', packageName: '@react-three/fiber', officialUrl: 'https://r3f.docs.pmnd.rs', repositoryUrl: 'https://github.com/pmndrs/react-three-fiber', tags: ['3d', 'react', 'threejs'] },
  { id: 'anim:theatre', name: 'Theatre.js', category: 'package', domain: 'animation_3d', ecosystem: 'npm', packageName: '@theatre/core', officialUrl: 'https://www.theatrejs.com', tags: ['3d', 'animation', 'sequencer'] },
  { id: 'anim:lenis', name: 'Lenis', category: 'package', domain: 'animation_3d', ecosystem: 'npm', packageName: 'lenis', officialUrl: 'https://lenis.darkroom.engineering', tags: ['scroll', 'smooth-scroll'] },
  { id: 'anim:lottie', name: 'Lottie Web', category: 'package', domain: 'animation_3d', ecosystem: 'npm', packageName: 'lottie-web', officialUrl: 'https://airbnb.io/lottie/', tags: ['animation', 'vector'] },
  { id: 'tool:lucide', name: 'Lucide', category: 'component_library', domain: 'frontend', ecosystem: 'npm', packageName: 'lucide-react', officialUrl: 'https://lucide.dev', repositoryUrl: 'https://github.com/lucide-icons/lucide', tags: ['icons', 'svg', 'ui'] },
  { id: 'tool:recharts', name: 'Recharts', category: 'package', domain: 'frontend', ecosystem: 'npm', packageName: 'recharts', officialUrl: 'https://recharts.org', tags: ['charts', 'dataviz', 'react'] },
  { id: 'tool:d3', name: 'D3.js', category: 'package', domain: 'frontend', ecosystem: 'npm', packageName: 'd3', officialUrl: 'https://d3js.org', tags: ['dataviz', 'svg', 'charts'] },
  { id: 'tool:tanstack-query', name: 'TanStack Query', category: 'package', domain: 'frontend', ecosystem: 'npm', packageName: '@tanstack/react-query', officialUrl: 'https://tanstack.com/query', tags: ['data-fetching', 'cache', 'react'] },
  { id: 'tool:tanstack-table', name: 'TanStack Table', category: 'package', domain: 'frontend', ecosystem: 'npm', packageName: '@tanstack/react-table', officialUrl: 'https://tanstack.com/table', tags: ['table', 'grid', 'headless'] },
  { id: 'tool:zustand', name: 'Zustand', category: 'package', domain: 'frontend', ecosystem: 'npm', packageName: 'zustand', officialUrl: 'https://zustand.docs.pmnd.rs', tags: ['state', 'react'] },
  { id: 'tool:storybook', name: 'Storybook', category: 'tool', domain: 'frontend', ecosystem: 'npm', packageName: 'storybook', officialUrl: 'https://storybook.js.org', tags: ['components', 'testing', 'ui-docs'] },

  // Backend & Databases (with authoritative GitHub repos)
  { id: 'be:express', name: 'Express', category: 'framework', domain: 'backend', ecosystem: 'npm', packageName: 'express', officialUrl: 'https://expressjs.com', repositoryUrl: 'https://github.com/expressjs/express', tags: ['api', 'http', 'nodejs'] },
  { id: 'be:fastify', name: 'Fastify', category: 'framework', domain: 'backend', ecosystem: 'npm', packageName: 'fastify', officialUrl: 'https://fastify.dev', repositoryUrl: 'https://github.com/fastify/fastify', tags: ['api', 'performance', 'nodejs'] },
  { id: 'be:nestjs', name: 'NestJS', category: 'framework', domain: 'backend', ecosystem: 'npm', packageName: '@nestjs/core', officialUrl: 'https://nestjs.com', repositoryUrl: 'https://github.com/nestjs/nest', tags: ['api', 'typescript', 'architecture'] },
  { id: 'be:hono', name: 'Hono', category: 'framework', domain: 'backend', ecosystem: 'npm', packageName: 'hono', officialUrl: 'https://hono.dev', llmsTxtUrl: 'https://hono.dev/llms.txt', repositoryUrl: 'https://github.com/honojs/hono', tags: ['api', 'edge', 'fast', 'typescript'] },
  { id: 'be:fastapi', name: 'FastAPI', category: 'framework', domain: 'backend', ecosystem: 'pip', packageName: 'fastapi', officialUrl: 'https://fastapi.tiangolo.com', repositoryUrl: 'https://github.com/fastapi/fastapi', tags: ['api', 'python', 'async', 'openapi'] },
  { id: 'be:django', name: 'Django', category: 'framework', domain: 'backend', ecosystem: 'pip', packageName: 'django', officialUrl: 'https://www.djangoproject.com', tags: ['web', 'python', 'orm'] },
  { id: 'be:flask', name: 'Flask', category: 'framework', domain: 'backend', ecosystem: 'pip', packageName: 'flask', officialUrl: 'https://flask.palletsprojects.com', tags: ['api', 'python', 'lightweight'] },
  { id: 'db:drizzle', name: 'Drizzle ORM', category: 'package', domain: 'database', ecosystem: 'npm', packageName: 'drizzle-orm', officialUrl: 'https://orm.drizzle.team', docsUrl: 'https://orm.drizzle.team/docs/overview', llmsTxtUrl: 'https://orm.drizzle.team/llms.txt', repositoryUrl: 'https://github.com/drizzle-team/drizzle-orm', tags: ['orm', 'sql', 'migrations', 'typescript'] },
  { id: 'db:prisma', name: 'Prisma', category: 'sdk', domain: 'database', ecosystem: 'npm', packageName: 'prisma', officialUrl: 'https://www.prisma.io/docs', repositoryUrl: 'https://github.com/prisma/prisma', tags: ['orm', 'sql', 'migrations', 'postgresql'] },
  { id: 'db:sqlalchemy', name: 'SQLAlchemy', category: 'package', domain: 'database', ecosystem: 'pip', packageName: 'sqlalchemy', officialUrl: 'https://docs.sqlalchemy.org', tags: ['orm', 'python', 'sql'] },
  { id: 'db:kysely', name: 'Kysely', category: 'package', domain: 'database', ecosystem: 'npm', packageName: 'kysely', officialUrl: 'https://kysely.dev', tags: ['query-builder', 'sql', 'typescript'] },
  { id: 'db:postgres', name: 'PostgreSQL', category: 'package_repository', domain: 'database', officialUrl: 'https://www.postgresql.org/docs/', docsUrl: 'https://www.postgresql.org/docs/', repositoryUrl: 'https://github.com/postgres/postgres', tags: ['sql', 'relational', 'database'] },
  { id: 'db:redis', name: 'Redis', category: 'package_repository', domain: 'database', officialUrl: 'https://redis.io/docs/latest/', repositoryUrl: 'https://github.com/redis/redis', tags: ['cache', 'queue', 'pubsub'] },
  { id: 'db:sqlite', name: 'SQLite', category: 'package_repository', domain: 'database', officialUrl: 'https://www.sqlite.org/docs.html', repositoryUrl: 'https://github.com/sqlite/sqlite', tags: ['sql', 'embedded', 'database'] },
  { id: 'db:mongodb', name: 'MongoDB', category: 'documentation', domain: 'database', officialUrl: 'https://www.mongodb.com/docs/', tags: ['nosql', 'document', 'database'] },
  { id: 'be:zod', name: 'Zod', category: 'package', domain: 'backend', ecosystem: 'npm', packageName: 'zod', officialUrl: 'https://zod.dev', llmsTxtUrl: 'https://zod.dev/llms.txt', repositoryUrl: 'https://github.com/colinhacks/zod', tags: ['validation', 'schema', 'typescript'] },
  { id: 'be:socketio', name: 'Socket.IO', category: 'package', domain: 'backend', ecosystem: 'npm', packageName: 'socket.io', officialUrl: 'https://socket.io/docs/v4/', repositoryUrl: 'https://github.com/socketio/socket.io', tags: ['realtime', 'websockets'] },
  { id: 'be:bullmq', name: 'BullMQ', category: 'package', domain: 'backend', ecosystem: 'npm', packageName: 'bullmq', officialUrl: 'https://docs.bullmq.io', tags: ['queue', 'redis', 'jobs'] },
  { id: 'be:otel', name: 'OpenTelemetry', category: 'sdk', domain: 'performance', ecosystem: 'npm', packageName: '@opentelemetry/api', officialUrl: 'https://opentelemetry.io/docs/', tags: ['observability', 'tracing', 'metrics'] },
  { id: 'be:pino', name: 'Pino', category: 'package', domain: 'backend', ecosystem: 'npm', packageName: 'pino', officialUrl: 'https://getpino.io', tags: ['logging', 'performance', 'nodejs'] },

  // Defensive Cybersecurity & Code Quality Tools
  { id: 'sec:semgrep', name: 'Semgrep', category: 'security_tool', domain: 'security', officialUrl: 'https://semgrep.dev/docs/', repositoryUrl: 'https://github.com/semgrep/semgrep', tags: ['sast', 'security', 'audit', 'defensive'] },
  { id: 'sec:gitleaks', name: 'Gitleaks', category: 'security_tool', domain: 'security', officialUrl: 'https://github.com/gitleaks/gitleaks', repositoryUrl: 'https://github.com/gitleaks/gitleaks', tags: ['secrets', 'scanner', 'defensive'] },
  { id: 'sec:trivy', name: 'Trivy', category: 'security_tool', domain: 'security', officialUrl: 'https://trivy.dev', repositoryUrl: 'https://github.com/aquasecurity/trivy', tags: ['cve', 'container-security', 'sbom', 'defensive'] },
  { id: 'sec:osv', name: 'OSV Scanner', category: 'security_tool', domain: 'security', officialUrl: 'https://google.github.io/osv-scanner/', repositoryUrl: 'https://github.com/google/osv-scanner', tags: ['dependencies', 'vulnerability', 'defensive'] },
  { id: 'sec:zap', name: 'OWASP ZAP', category: 'security_tool', domain: 'security', officialUrl: 'https://www.zaproxy.org/docs/', repositoryUrl: 'https://github.com/zaproxy/zaproxy', tags: ['dast', 'authorized-testing', 'defensive'] },
  { id: 'sec:codeql', name: 'CodeQL', category: 'security_tool', domain: 'security', officialUrl: 'https://codeql.github.com/docs/', repositoryUrl: 'https://github.com/github/codeql', tags: ['sast', 'audit', 'defensive'] },
  { id: 'sec:checkov', name: 'Checkov', category: 'security_tool', domain: 'security', ecosystem: 'pip', packageName: 'checkov', officialUrl: 'https://www.checkov.io', repositoryUrl: 'https://github.com/bridgecrewio/checkov', tags: ['iac', 'misconfiguration', 'defensive'] },
  { id: 'sec:sonarqube', name: 'SonarQube', category: 'security_tool', domain: 'security', officialUrl: 'https://docs.sonarsource.com', tags: ['quality', 'security', 'audit'] },
  { id: 'sec:syft', name: 'Syft (SBOM)', category: 'security_tool', domain: 'security', repositoryUrl: 'https://github.com/anchore/syft', tags: ['sbom', 'supply-chain', 'defensive'] },

  // Android, Cross-Platform & Desktop
  { id: 'mob:kotlin', name: 'Kotlin', category: 'sdk', domain: 'android', officialUrl: 'https://kotlinlang.org/docs/', docsUrl: 'https://kotlinlang.org/docs/', repositoryUrl: 'https://github.com/JetBrains/kotlin', tags: ['android', 'jvm', 'multiplatform'] },
  { id: 'mob:androidx', name: 'AndroidX', category: 'sdk', domain: 'android', officialUrl: 'https://developer.android.com/jetpack/androidx', repositoryUrl: 'https://github.com/androidx/androidx', tags: ['android', 'room', 'workmanager'] },
  { id: 'mob:compose', name: 'Jetpack Compose', category: 'framework', domain: 'android', officialUrl: 'https://developer.android.com/compose', repositoryUrl: 'https://github.com/androidx/androidx', tags: ['android', 'ui', 'kotlin'] },
  { id: 'mob:retrofit', name: 'Retrofit & OkHttp', category: 'package', domain: 'android', ecosystem: 'maven', packageName: 'com.squareup.retrofit2:retrofit', officialUrl: 'https://square.github.io/retrofit/', tags: ['android', 'http', 'kotlin'] },
  { id: 'mob:react-native', name: 'React Native', category: 'framework', domain: 'cross_platform', ecosystem: 'npm', packageName: 'react-native', officialUrl: 'https://reactnative.dev/docs/getting-started', repositoryUrl: 'https://github.com/facebook/react-native', tags: ['mobile', 'android', 'ios'] },
  { id: 'mob:expo', name: 'Expo', category: 'framework', domain: 'cross_platform', ecosystem: 'npm', packageName: 'expo', officialUrl: 'https://docs.expo.dev/', llmsTxtUrl: 'https://docs.expo.dev/llms.txt', repositoryUrl: 'https://github.com/expo/expo', tags: ['mobile', 'react-native'] },
  { id: 'mob:flutter', name: 'Flutter', category: 'framework', domain: 'cross_platform', officialUrl: 'https://docs.flutter.dev', repositoryUrl: 'https://github.com/flutter/flutter', tags: ['mobile', 'desktop', 'dart'] },
  { id: 'mob:capacitor', name: 'Capacitor', category: 'framework', domain: 'cross_platform', ecosystem: 'npm', packageName: '@capacitor/core', officialUrl: 'https://capacitorjs.com/docs', repositoryUrl: 'https://github.com/ionic-team/capacitor', tags: ['mobile', 'web', 'hybrid'] },
  { id: 'desk:electron', name: 'Electron', category: 'framework', domain: 'desktop', ecosystem: 'npm', packageName: 'electron', officialUrl: 'https://www.electronjs.org/docs/latest/', tags: ['desktop', 'chromium', 'nodejs'] },
  { id: 'desk:tauri', name: 'Tauri', category: 'framework', domain: 'desktop', ecosystem: 'cargo', packageName: 'tauri', officialUrl: 'https://v2.tauri.app', llmsTxtUrl: 'https://v2.tauri.app/llms.txt', tags: ['desktop', 'rust', 'webview'] },
  { id: 'desk:qt', name: 'Qt', category: 'framework', domain: 'desktop', officialUrl: 'https://doc.qt.io', tags: ['desktop', 'cpp', 'python'] },
  { id: 'desk:gtk', name: 'GTK', category: 'framework', domain: 'desktop', officialUrl: 'https://docs.gtk.org', tags: ['desktop', 'linux', 'ui'] },
  { id: 'desk:avalonia', name: 'Avalonia UI', category: 'framework', domain: 'desktop', officialUrl: 'https://docs.avaloniaui.net', tags: ['desktop', 'dotnet', 'cross-platform'] },

  // AI, Agents, Testing & Automation
  { id: 'ai:vercel-ai', name: 'Vercel AI SDK', category: 'sdk', domain: 'ai_agents', ecosystem: 'npm', packageName: 'ai', officialUrl: 'https://ai-sdk.dev/', llmsTxtUrl: 'https://ai-sdk.dev/llms.txt', repositoryUrl: 'https://github.com/vercel/ai', tags: ['ai', 'llm', 'streaming', 'agents'] },
  { id: 'ai:langchain', name: 'LangChain', category: 'framework', domain: 'ai_agents', ecosystem: 'npm', packageName: 'langchain', officialUrl: 'https://js.langchain.com/docs/', repositoryUrl: 'https://github.com/langchain-ai/langchain', tags: ['ai', 'agents', 'rag'] },
  { id: 'ai:langgraph', name: 'LangGraph', category: 'framework', domain: 'ai_agents', ecosystem: 'npm', packageName: '@langchain/langgraph', officialUrl: 'https://langchain-ai.github.io/langgraphjs/', repositoryUrl: 'https://github.com/langchain-ai/langgraph', tags: ['ai', 'agents', 'workflow'] },
  { id: 'ai:llamaindex', name: 'LlamaIndex', category: 'framework', domain: 'ai_agents', ecosystem: 'pip', packageName: 'llama-index', officialUrl: 'https://docs.llamaindex.ai', repositoryUrl: 'https://github.com/run-llama/llama_index', tags: ['ai', 'rag', 'python'] },
  { id: 'ai:mastra', name: 'Mastra', category: 'framework', domain: 'ai_agents', ecosystem: 'npm', packageName: '@mastra/core', officialUrl: 'https://mastra.ai/docs', repositoryUrl: 'https://github.com/mastra-ai/mastra', tags: ['ai', 'agents', 'typescript'] },
  { id: 'ai:crewai', name: 'CrewAI', category: 'framework', domain: 'ai_agents', ecosystem: 'pip', packageName: 'crewai', officialUrl: 'https://docs.crewai.com', repositoryUrl: 'https://github.com/crewAIInc/crewAI', tags: ['ai', 'agents', 'python'] },
  { id: 'ai:mcp-ts-sdk', name: 'MCP TypeScript SDK', category: 'sdk', domain: 'ai_agents', ecosystem: 'npm', packageName: '@modelcontextprotocol/sdk', officialUrl: 'https://modelcontextprotocol.io/', llmsTxtUrl: 'https://modelcontextprotocol.io/llms.txt', repositoryUrl: 'https://github.com/modelcontextprotocol/typescript-sdk', tags: ['mcp', 'tools', 'agents', 'typescript'] },
  { id: 'ai:openai-agents', name: 'OpenAI Agents SDK', category: 'sdk', domain: 'ai_agents', ecosystem: 'npm', packageName: '@openai/agents', officialUrl: 'https://openai.github.io/openai-agents-js/', tags: ['ai', 'agents', 'openai'] },
  { id: 'ai:e2b', name: 'E2B', category: 'sdk', domain: 'ai_agents', ecosystem: 'npm', packageName: '@e2b/code-interpreter', officialUrl: 'https://e2b.dev/docs', tags: ['sandbox', 'code-execution', 'agents'] },
  { id: 'test:playwright', name: 'Playwright', category: 'tool', domain: 'testing', ecosystem: 'npm', packageName: 'playwright', officialUrl: 'https://playwright.dev', repositoryUrl: 'https://github.com/microsoft/playwright', tags: ['e2e', 'browser', 'automation'] },
  { id: 'test:puppeteer', name: 'Puppeteer', category: 'tool', domain: 'testing', ecosystem: 'npm', packageName: 'puppeteer', officialUrl: 'https://pptr.dev', tags: ['browser', 'automation', 'testing'] },
  { id: 'test:vitest', name: 'Vitest', category: 'tool', domain: 'testing', ecosystem: 'npm', packageName: 'vitest', officialUrl: 'https://vitest.dev', tags: ['unit-test', 'vite', 'typescript'] },
  { id: 'test:jest', name: 'Jest', category: 'tool', domain: 'testing', ecosystem: 'npm', packageName: 'jest', officialUrl: 'https://jestjs.io/docs/getting-started', tags: ['unit-test', 'javascript'] },
  { id: 'test:pytest', name: 'Pytest', category: 'tool', domain: 'testing', ecosystem: 'pip', packageName: 'pytest', officialUrl: 'https://docs.pytest.org', tags: ['unit-test', 'python'] }
]);

export function searchSeedDirectory(query = '', { category = null, domain = null, ecosystem = null, limit = 15 } = {}) {
  const tokens = String(query || '').toLowerCase().split(/[^a-z0-9@._/-]+/).filter(t => t.length >= 2);
  const scored = [];
  for (const item of SEED_ECOSYSTEM_DIRECTORY) {
    if (category && item.category !== category) continue;
    if (domain && item.domain !== domain) continue;
    if (ecosystem && item.ecosystem !== ecosystem) continue;
    const hay = `${item.name} ${item.owner || ''} ${item.packageName || ''} ${item.repositoryUrl || ''} ${item.category} ${item.domain} ${item.description || ''} ${(item.tags || []).join(' ')}`.toLowerCase();
    if (!tokens.length) {
      scored.push({ score: 1, item });
      continue;
    }
    let score = 0;
    for (const tok of tokens) {
      if (item.name.toLowerCase() === tok || (item.packageName || '').toLowerCase() === tok) score += 10;
      else if (item.name.toLowerCase().includes(tok)) score += 4;
      else if ((item.tags || []).some(t => t.toLowerCase() === tok)) score += 3;
      else if (hay.includes(tok)) score += 1;
    }
    if (score > 0) scored.push({ score, item });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
    .slice(0, Math.min(80, Math.max(1, Number(limit) || 15)))
    .map(({ item }) => ({ ...item, provenance: 'directory-seed', knowledgeStatus: 'unverified' }));
}
