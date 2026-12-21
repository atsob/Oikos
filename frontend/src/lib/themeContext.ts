import { createContext, useContext } from 'react'

export type Theme = 'light' | 'dark' | 'system'

interface ThemeCtx { theme: Theme; setTheme: (t: Theme) => void; isDark: boolean }
export const Ctx = createContext<ThemeCtx>({ theme: 'system', setTheme: () => {}, isDark: false })

export const useTheme = () => useContext(Ctx)
