import { useAuth } from '../context/AuthContext'
import { useTheme, THEME_STYLES } from '../context/ThemeContext'
import { useNavigate, Link, useLocation } from 'react-router-dom'
import { useEffect, useState, useRef, useCallback } from 'react'
import { supabase } from '../services/supabase'
import { db } from '../services/db'
import { hasFeature } from '../utils/featureGate'
import { useProductScope, showsMobiles } from '../utils/productScope'
import {
  LayoutDashboard, ShoppingCart, Package, Layers, Boxes,
  Users, BookOpen, MessageSquare, Receipt, Truck,
  ShoppingBag, History, Wallet, BarChart3, UserCog,
  Settings as SettingsIcon, Trash2, LifeBuoy, Lock, Store,
  Volume2, VolumeX, Sun, Moon, Palette, Check, Landmark, Smartphone, Send, RefreshCw
} from 'lucide-react'
import { getPendingWhatsAppQueueCount } from '../services/whatsappQueueService'
import BroadcastBanner from './BroadcastBanner'
import useShopNotifications from '../hooks/useShopNotifications'
import { ShopUpdatesSection, ShopUpdatePopup } from './ShopNotifications'
import { canDeleteNotifications } from '../services/notificationService'

let lastLayoutFetchTime = 0

function Layout({ children }) {
  const { user, logout, stopImpersonating, authorizedShops, branches, switchTenantContext, sessionDisconnected, signInAgain } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const { isDark, toggleTheme, soundEnabled, toggleSound, themeStyle, setThemeStyle } = useTheme()
  const [showThemeModal, setShowThemeModal] = useState(false)
  // Shops that sell accessories only hide the mobile-specific tools.
  const scopeShowsMobiles = showsMobiles(useProductScope(user?.shop_id))

  const [lowStock, setLowStock] = useState([])
  const [shopName, setShopName] = useState(() => {
    const sid = user?.shop_id
    return (sid ? localStorage.getItem(`shop_name_${sid}`) : null) || 'EDGEX POS'
  })
  const [shopLogo, setShopLogo] = useState(() => {
    const sid = user?.shop_id
    return (sid ? localStorage.getItem(`shop_logo_${sid}`) : null) || ''
  })
  const [announcements, setAnnouncements] = useState([])
  const [showNotifications, setShowNotifications] = useState(false)
  const [showUserDropdown, setShowUserDropdown] = useState(false)
  const [isOnline, setIsOnline] = useState(navigator.onLine)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    return localStorage.getItem('sidebar_collapsed') === 'true'
  })
  const [compactMode, setCompactMode] = useState(() => {
    const saved = localStorage.getItem('compact_mode')
    return saved === null ? true : saved === 'true'
  })
  const [waQueueCount, setWaQueueCount] = useState(0)
  const [syncAttentionCount, setSyncAttentionCount] = useState(0)
  const [pendingSyncCount, setPendingSyncCount] = useState(0)
  const dropdownRef = useRef(null)
  const userDropdownRef = useRef(null)

  // Updates pushed from the superadmin portal (bell list + one-time popup)
  const shopUpdates = useShopNotifications(user)
  const { clearNew: clearNewUpdates } = shopUpdates
  const wasBellOpen = useRef(false)
  useEffect(() => {
    // "New" highlights last until the bell list has been opened and closed once
    if (wasBellOpen.current && !showNotifications) clearNewUpdates()
    wasBellOpen.current = showNotifications
  }, [showNotifications, clearNewUpdates])
  const bellCount = lowStock.length + shopUpdates.newCount

  const fetchWaQueueCount = async () => {
    if (!user?.shop_id) return
    try {
      const count = await getPendingWhatsAppQueueCount(user.shop_id)
      setWaQueueCount(count)
    } catch (_) {}
  }

  const fetchSyncAttentionCount = useCallback(async () => {
    try {
      const [failed, queued] = await Promise.all([db.sync_dead_letter?.toArray?.() || [], db.sync_queue.toArray()])
      setSyncAttentionCount(failed.filter(row => String(row.shop_id) === String(user?.shop_id)).length)
      setPendingSyncCount(queued.filter(row => String(row.shop_id ?? row.data?.shop_id ?? '') === String(user?.shop_id)).length)
    } catch (_) {}
  }, [user?.shop_id])

  const toggleSidebar = () => {
    const newVal = !sidebarCollapsed
    setSidebarCollapsed(newVal)
    localStorage.setItem('sidebar_collapsed', String(newVal))
  }

  const toggleCompactMode = () => {
    const newVal = !compactMode
    setCompactMode(newVal)
    localStorage.setItem('compact_mode', String(newVal))
  }

  useEffect(() => {
    const now = Date.now()
    const shouldFetch = (now - lastLayoutFetchTime) > 60 * 1000

    if (shouldFetch) {
      lastLayoutFetchTime = now
      fetchLowStock()
      fetchShopName()
      fetchAnnouncements()
      fetchWaQueueCount()
      fetchSyncAttentionCount()
    }

    const interval = setInterval(() => {
      lastLayoutFetchTime = Date.now()
      fetchLowStock()
      fetchShopName()
      fetchAnnouncements()
      fetchWaQueueCount()
      fetchSyncAttentionCount()
    }, 30 * 1000)
    return () => clearInterval(interval)
  }, [user?.shop_id, fetchSyncAttentionCount])

  const fetchShopName = async () => {
    if (!user?.shop_id) return
    const sid = user.shop_id
    try {
      const { data } = await supabase.from('shops').select('*').eq('id', sid).maybeSingle()
      if (data?.name) {
        setShopName(data.name)
        localStorage.setItem(`shop_name_${sid}`, data.name)
      }
      // For logo: always prefer the locally-saved version (set immediately on upload)
      // Only fall back to Supabase value if we have nothing locally
      const localLogo = localStorage.getItem(`shop_logo_${sid}`) || ''
      if (localLogo) {
        setShopLogo(localLogo)
      } else if (data?.logo_url) {
        setShopLogo(data.logo_url)
        localStorage.setItem(`shop_logo_${sid}`, data.logo_url)
      }
    } catch (e) {
      const cachedName = localStorage.getItem(`shop_name_${sid}`)
      if (cachedName) setShopName(cachedName)
      const cachedLogo = localStorage.getItem(`shop_logo_${sid}`) || ''
      if (cachedLogo) setShopLogo(cachedLogo)
    }
  }

  useEffect(() => {
    // Re-read logo + shop name whenever Settings saves them to localStorage
    const handleStorage = () => {
      const sid = user?.shop_id
      const freshLogo = sid ? localStorage.getItem(`shop_logo_${sid}`) || '' : ''
      const freshName = sid ? localStorage.getItem(`shop_name_${sid}`) || '' : ''
      if (freshLogo) setShopLogo(freshLogo)
      if (freshName) setShopName(freshName)
    }
    window.addEventListener('storage', handleStorage)

    const handleOnline = () => setIsOnline(true)
    const handleOffline = () => setIsOnline(false)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    const checkActualConnectivity = async () => {
      try {
        const { error } = await supabase.from('shops').select('id').limit(1)
        if (!error || error.status < 500) {
          setIsOnline(true)
        }
      } catch (_) {
        if (!navigator.onLine) setIsOnline(false)
      }
    }
    checkActualConnectivity()
    const pingTimer = setInterval(checkActualConnectivity, 60000)

    const handleClickOutside = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setShowNotifications(false)
      }
      if (userDropdownRef.current && !userDropdownRef.current.contains(event.target)) {
        setShowUserDropdown(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      clearInterval(pingTimer)
      document.removeEventListener('mousedown', handleClickOutside)
      window.removeEventListener('storage', handleStorage)
    }
  }, [])

  const fetchLowStock = async () => {
    if (!user?.shop_id) return
    const { data } = await supabase
      .from('products')
      .select('name, stock_quantity, low_stock_threshold')
      .eq('shop_id', user.shop_id)

    if (data) {
      const filtered = data.filter(p => Number(p.stock_quantity) <= Number(p.low_stock_threshold || 10))
      setLowStock(filtered)
    }
  }

  const fetchAnnouncements = async () => {
    try {
      const { data, error } = await supabase
        .from('announcements')
        .select('*')
        .eq('is_active', true)
        .or(`shop_id.is.null,shop_id.eq.${user.shop_id}`)
        .order('created_at', { ascending: false })

      if (!error && data) setAnnouncements(data)
    } catch (_) {
      // announcements table optional
    }
  }


  const handleLogout = () => {
    logout()
    navigate('/')
  }

  const hasAccess = (moduleName, allowedRoles = []) => {
    const role = (user?.role || '').toLowerCase()
    if (['admin', 'superadmin', 'owner'].includes(role) || user?.isImpersonating) return true
    if (user?.permissions && Array.isArray(user.permissions)) {
      if (user.permissions.includes(moduleName) || user.permissions.includes('*')) return true
    }
    return allowedRoles.some(r => r.toLowerCase() === role)
  }

  const pageTitle = location.pathname.split('/').pop().replace('-', ' ').toUpperCase() || 'DASHBOARD'

  return (
    <div className={`flex h-screen bg-[#f5f5f7] dark:bg-[#000000] overflow-hidden text-[#1d1d1f] dark:text-[#f5f5f7] ${compactMode ? 'compact-mode' : ''}`}>

      {/* Mobile Overlay */}
      {sidebarOpen && (
        <div className="fixed inset-0 bg-black/50 z-40 md:hidden" onClick={() => setSidebarOpen(false)} />
      )}

      {/* Sidebar */}
      <div className={`sidebar-panel fixed md:static inset-y-0 left-0 bg-[#f5f5f7] dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] border-r border-[#e5e5ea] dark:border-[#2c2c2e] flex flex-col shrink-0 z-50 transform transition-transform duration-300 ease-in-out ${sidebarOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'} ${sidebarCollapsed ? 'md:w-16' : 'md:w-64'} w-64`}>
        {/* Logo */}
        <div className={`p-4 border-b border-[#e5e5ea] dark:border-[#2c2c2e] flex ${sidebarCollapsed ? 'flex-col items-center gap-3' : 'items-center justify-between gap-2'} transition-all`}>
          <div className="flex items-center gap-3 min-w-0">
            {shopLogo ? (
              <div className="w-8 h-8 rounded-lg bg-white dark:bg-[#2c2c2e] border border-[#e5e5ea] dark:border-[#38383a] overflow-hidden flex-shrink-0 flex items-center justify-center p-0.5 shadow-xs">
                <img src={shopLogo} alt="Logo" className="max-w-full max-h-full object-contain" />
              </div>
            ) : (
              <div className="w-8 h-8 bg-[#0071e3] text-white rounded-lg flex items-center justify-center font-bold text-sm shadow-md shadow-blue-500/20 flex-shrink-0">
                {shopName.charAt(0).toUpperCase()}
              </div>
            )}
            {!sidebarCollapsed && (
              <div className="min-w-0">
                <h1 className="text-sm font-black tracking-tight leading-none uppercase truncate w-28 text-[#1d1d1f] dark:text-[#f5f5f7]">{shopName}</h1>
                <p className="text-xs text-[#6e6e73] dark:text-[#98989d] uppercase font-bold tracking-wider mt-0.5">Control Panel</p>
              </div>
            )}
          </div>
          
          {/* Collapse Toggle Button (Desktop Only) */}
          <button 
            onClick={toggleSidebar} 
            className="hidden md:flex items-center justify-center w-6 h-6 rounded-lg bg-[#e5e5ea] dark:bg-[#2c2c2e] hover:bg-[#d1d1d6] dark:hover:bg-[#3a3a3c] text-[#636366] dark:text-[#aeaeb2] hover:text-[#1d1d1f] dark:hover:text-white transition cursor-pointer flex-shrink-0 text-xs"
            title={sidebarCollapsed ? "Expand Sidebar" : "Collapse Sidebar"}
          >
            {sidebarCollapsed ? "▶" : "◀"}
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 p-4 overflow-y-auto custom-scrollbar">
          <ul className="space-y-1">
            <NavHeader label="Main" collapsed={sidebarCollapsed} />
            <NavItem to="/dashboard" icon={<LayoutDashboard size={18} />} label="Dashboard" active={location.pathname === '/dashboard'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            {hasAccess('pos', ['admin', 'manager', 'cashier']) && (
              <NavItem to="/pos" icon={<ShoppingCart size={18} />} label="POS Billing" active={location.pathname === '/pos'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {scopeShowsMobiles && hasAccess('pos', ['admin', 'manager', 'cashier']) && (
              <NavItem to="/exchange" icon={<RefreshCw size={18} />} label="Phone Exchange" active={location.pathname === '/exchange'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}

            <NavHeader label="Inventory & Products" collapsed={sidebarCollapsed} />
            {hasAccess('products', ['admin', 'manager']) && (
              <NavItem to="/products" icon={<Package size={18} />} label="Products" active={location.pathname === '/products'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('categories', ['admin', 'manager']) && (
              <NavItem to="/master-data" icon={<Layers size={18} />} label="Master Data"
                active={location.pathname.startsWith('/master-data') || location.pathname === '/categories' || location.pathname === '/brands'}
                onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('inventory', ['admin', 'manager', 'accountant']) && (
              <NavItem to="/inventory" icon={<Boxes size={18} />} label="Stock Inventory" active={location.pathname === '/inventory'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {scopeShowsMobiles && hasAccess('inventory', ['admin', 'manager', 'cashier']) && (
              <NavItem
                to="/custody"
                icon={<Smartphone size={18} />}
                label="Phone Custody & Hold"
                active={location.pathname === '/custody' || location.pathname === '/phone-custody'}
                onClick={() => setSidebarOpen(false)}
                collapsed={sidebarCollapsed}
              />
            )}

            <NavHeader label="Sales & Customers" collapsed={sidebarCollapsed} />
            {hasAccess('customers', ['admin', 'manager', 'cashier']) && (
              <NavItem to="/customers" icon={<Users size={18} />} label="Customers" active={location.pathname === '/customers'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('customers', ['admin', 'manager', 'cashier']) && (
              <NavItem to="/customer-ledger" icon={<BookOpen size={18} />} label="Customer Ledger" active={location.pathname === '/customer-ledger'} locked={!hasFeature('customer_ledger')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('customers', ['admin', 'manager', 'cashier']) && (
              <NavItem to="/whatsapp-queue" icon={<Send size={18} />} label="WhatsApp Outbox" active={location.pathname === '/whatsapp-queue' || location.pathname === '/whatsapp/queue'} locked={!hasFeature('whatsapp')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} badge={waQueueCount > 0 ? waQueueCount : null} />
            )}
            {hasAccess('customers', ['admin', 'manager', 'cashier']) && (
              <NavItem to="/whatsapp" icon={<MessageSquare size={18} />} label="WhatsApp Broadcast" active={location.pathname === '/whatsapp'} locked={!hasFeature('whatsapp')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('sales', ['admin', 'manager', 'accountant']) && (
              <NavItem to="/sales" icon={<Receipt size={18} />} label="Sales History" active={location.pathname === '/sales'} locked={!hasFeature('sales_history')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}

            <NavHeader label="Procurement" collapsed={sidebarCollapsed} />
            {hasAccess('suppliers', ['admin', 'manager']) && (
              <NavItem to="/suppliers" icon={<Truck size={18} />} label="Suppliers" active={location.pathname === '/suppliers'} locked={!hasFeature('suppliers')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('purchases', ['admin', 'manager']) && (
              <NavItem to="/purchases" icon={<ShoppingBag size={18} />} label="Purchases" active={location.pathname === '/purchases'} locked={!hasFeature('purchases')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('purchase-history', ['admin', 'manager', 'accountant']) && (
              <NavItem to="/purchase-history" icon={<History size={18} />} label="Purchase History" active={location.pathname === '/purchase-history'} locked={!hasFeature('purchases')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}

            <NavHeader label="Accounts & Admin" collapsed={sidebarCollapsed} />
            {hasAccess('expenses', ['admin', 'manager', 'accountant']) && (
              <NavItem to="/accounts" icon={<Landmark size={18} />} label="Bank Accounts & Balances" active={location.pathname === '/accounts' || location.pathname === '/bank-accounts'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('expenses', ['admin']) && (
              <NavItem to="/expenses" icon={<Wallet size={18} />} label="Expenses" active={location.pathname === '/expenses'} locked={!hasFeature('expenses')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('reports', ['admin', 'manager', 'accountant']) && (
              <NavItem to="/reports" icon={<BarChart3 size={18} />} label="Reports" active={location.pathname === '/reports'} locked={!hasFeature('reports')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('users', ['admin']) && (
              <NavItem to="/users" icon={<UserCog size={18} />} label="Manage Users" active={location.pathname === '/users'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}

            <NavHeader label="Settings & System" collapsed={sidebarCollapsed} />
            {hasAccess('settings', ['admin']) && (
              <NavItem to="/settings" icon={<SettingsIcon size={18} />} label="Settings" active={location.pathname === '/settings'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            {hasAccess('trash', ['admin']) && (
              <NavItem to="/trash" icon={<Trash2 size={18} />} label="Trash Bin" active={location.pathname === '/trash'} locked={!hasFeature('trash_bin')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
            <NavItem to="/guide" icon={<BookOpen size={18} />} label="User Guide & Manual" active={location.pathname === '/guide'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            <NavItem to="/support" icon={<LifeBuoy size={18} />} label="Support & Tickets" active={location.pathname === '/support'} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            {user?.role === 'superadmin' && (
              <NavItem to="/superadmin" icon={<ShieldCheck size={18} />} label="Superadmin Portal" active={location.pathname.startsWith('/superadmin') || location.pathname.startsWith('/admin')} onClick={() => setSidebarOpen(false)} collapsed={sidebarCollapsed} />
            )}
          </ul>
        </nav>

        {/* Quick User Guide Button at Sidebar Bottom */}
        {!sidebarCollapsed ? (
          <div className="p-3 border-t border-[#e5e5ea] dark:border-[#2c2c2e] bg-blue-50/60 dark:bg-blue-950/20">
            <Link
              to="/guide"
              onClick={() => setSidebarOpen(false)}
              className="w-full py-2 px-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white rounded-xl text-xs font-bold transition flex items-center justify-between shadow-xs cursor-pointer group"
            >
              <div className="flex items-center gap-2">
                <span className="text-sm">📖</span>
                <span>Help & Guides</span>
              </div>
              <span className="text-xs bg-white/20 px-1.5 py-0.5 rounded group-hover:translate-x-0.5 transition-transform">→</span>
            </Link>
          </div>
        ) : (
          <div className="p-2 border-t border-[#e5e5ea] dark:border-[#2c2c2e] flex justify-center">
            <Link
              to="/guide"
              onClick={() => setSidebarOpen(false)}
              className="w-10 h-10 rounded-xl bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/40 text-blue-600 flex items-center justify-center transition"
              title="Help & User Guides"
            >
              <BookOpen size={18} />
            </Link>
          </div>
        )}

        {/* Credits */}
        {!sidebarCollapsed && (
          <div className="p-3 border-t border-[#e5e5ea] dark:border-[#2c2c2e] bg-[#f5f5f7] dark:bg-[#1c1c1e] flex flex-col gap-2">
            <div className="text-center px-1">
              <p className="text-xs text-[#6e6e73] dark:text-[#98989d] font-semibold uppercase tracking-wider mb-0.5">Developed with <span className="text-[#ff3b30]">❤︎</span> by</p>
              <p className="text-xs text-[#1d1d1f] dark:text-[#f5f5f7] font-semibold leading-tight">EdgeX Digital<br />& Babar Joya</p>
              <p className="text-xs font-mono text-[#6e6e73] dark:text-[#98989d] mt-0.5">📞 0301-2616367</p>
            </div>
          </div>
        )}
      </div>

      {/* Main Container */}
      <div className="flex-1 flex flex-col min-w-0 h-screen overflow-hidden">

        {/* Top Header */}
        <header className="app-topbar h-14 sm:h-16 bg-white border-b border-gray-200 px-3 sm:px-4 md:px-6 flex items-center justify-between shrink-0 shadow-sm z-20 transition-all">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen(!sidebarOpen)}
              aria-label="Toggle navigation menu"
              className="md:hidden w-8 h-8 flex items-center justify-center text-xl cursor-pointer hover:bg-gray-100 dark:hover:bg-white/10 rounded-lg transition active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 flex-shrink-0"
            >
              ☰
            </button>
            <div className="flex flex-col min-w-0">
              <span className="text-gray-900 font-black tracking-tight text-sm sm:text-lg leading-none truncate max-w-[140px] sm:max-w-[300px]">{shopName}</span>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="text-gray-500 font-bold tracking-tight text-xs uppercase">{pageTitle}</span>
                <span className="text-gray-300 text-xs">•</span>
                <span className="text-blue-600 font-semibold text-xs bg-blue-50 px-1.5 py-0.5 rounded border border-blue-100 flex items-center gap-1 truncate max-w-[110px] sm:max-w-[160px]">
                  <span>🏪</span> <span className="truncate">{user?.branch_name || 'Main Branch'}</span>
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-4 flex-shrink-0">
            {/* Audio Feedback Toggle */}
            <button
              type="button"
              onClick={toggleSound}
              data-sound="toggle"
              aria-label={soundEnabled ? "Mute sound effects" : "Enable sound effects"}
              className={`hidden sm:flex px-2 py-1 sm:px-2.5 sm:py-1.5 rounded-xl border text-xs sm:text-xs font-semibold transition active:scale-95 flex items-center gap-1.5 cursor-pointer select-none ${
                soundEnabled
                  ? 'bg-blue-50 dark:bg-blue-950/40 text-[#0071e3] dark:text-[#2997ff] border-blue-200 dark:border-blue-900/60 shadow-xs'
                  : 'bg-white dark:bg-[#2c2c2e] text-[#6e6e73] dark:text-[#98989d] border-[#e5e5ea] dark:border-[#38383a]'
              }`}
              title={soundEnabled ? "Sound Effects Enabled (Click to Mute)" : "Sound Effects Muted (Click to Enable)"}
            >
              {soundEnabled ? <Volume2 size={14} className="text-[#0071e3] dark:text-[#2997ff]" /> : <VolumeX size={14} />}
              <span className="hidden lg:inline">{soundEnabled ? "Audio On" : "Audio Muted"}</span>
            </button>

            {/* Apple Theme Switch (Light / Dark) */}
            <button
              type="button"
              onClick={toggleTheme}
              data-sound="toggle"
              aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
              className="px-2 py-1 sm:px-2.5 sm:py-1.5 rounded-xl border border-[#e5e5ea] dark:border-[#38383a] bg-white dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] hover:bg-black/[0.04] dark:hover:bg-white/[0.08] text-xs sm:text-xs font-semibold transition active:scale-95 flex items-center gap-1.5 cursor-pointer select-none shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
              title={isDark ? "Switch to Apple Light Mode" : "Switch to Apple Dark Mode"}
            >
              {isDark ? (
                <>
                  <Sun size={14} className="text-[#ff9f0a]" />
                  <span className="hidden sm:inline">Light</span>
                </>
              ) : (
                <>
                  <Moon size={14} className="text-[#5856d6]" />
                  <span className="hidden sm:inline">Dark</span>
                </>
              )}
            </button>

            {/* OS Design Theme Switcher Modal Trigger */}
            <button
              type="button"
              onClick={() => setShowThemeModal(true)}
              data-sound="click"
              aria-label="Open theme customization menu"
              className="hidden sm:flex px-2 py-1 sm:px-2.5 sm:py-1.5 rounded-xl border border-[#e5e5ea] dark:border-[#38383a] bg-white dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] hover:bg-black/[0.04] dark:hover:bg-white/[0.08] text-xs sm:text-xs font-semibold transition active:scale-95 flex items-center gap-1.5 cursor-pointer select-none shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
              title="Select OS Design Theme (Apple, Glass, Pixel, OnePlus, Samsung)"
            >
              <Palette size={14} className="text-[#0071e3] dark:text-[#2997ff]" />
              <span className="hidden md:inline font-medium">
                {THEME_STYLES.find(t => t.id === themeStyle)?.badge || 'Theme'}
              </span>
            </button>

            {/* Compact Mode Toggle */}
            <button
              onClick={toggleCompactMode}
              aria-label={compactMode ? "Switch to normal view" : "Switch to compact view"}
              className={`hidden sm:flex px-2 py-1 sm:px-2.5 sm:py-1.5 rounded-xl border text-xs sm:text-xs font-bold transition flex items-center gap-1.5 cursor-pointer select-none ${
                compactMode
                  ? 'bg-blue-50 text-blue-600 border-blue-100 shadow-sm shadow-blue-50'
                  : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-50'
              }`}
              title={compactMode ? "Switch to Normal View" : "Switch to Compact View"}
            >
              <span>{compactMode ? "🔎" : "🔍"}</span>
              <span className="hidden sm:inline">{compactMode ? "Compact UI" : "Normal UI"}</span>
            </button>

            {/* Status Indicator — dot only on mobile, full pill on sm+ */}
            <div className={`flex items-center gap-1.5 rounded-full font-black uppercase tracking-widest ${isOnline ? 'text-green-600' : 'text-orange-600 animate-pulse'}`}>
              <span className={`w-2 h-2 rounded-full flex-shrink-0 ${isOnline ? 'bg-green-500' : 'bg-orange-500'}`}></span>
              <span className={`hidden sm:inline text-xs px-2 py-1 rounded-full border ${isOnline ? 'bg-green-50 border-green-100' : 'bg-orange-50 border-orange-100'}`}>
                {isOnline ? 'System Online' : 'Offline Mode'}
              </span>
            </div>

            {/* Notification Bell */}
            <div className="relative" ref={dropdownRef}>
              <button
                onClick={() => setShowNotifications(!showNotifications)}
                aria-label={`Notifications${bellCount ? ` (${bellCount})` : ''}`}
                aria-expanded={showNotifications}
                className={`p-2 rounded-full transition relative group ${showNotifications ? 'bg-blue-50 text-blue-600' : 'text-gray-500 hover:bg-gray-100'}`}
              >
                <div className={`${bellCount > 0 ? 'animate-bounce-slow' : ''}`}>
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                  </svg>
                </div>
                {bellCount > 0 && (
                  <span className={`absolute top-1.5 right-1.5 min-w-4 h-4 px-0.5 text-white text-xs font-black rounded-full flex items-center justify-center border-2 border-white ${shopUpdates.newCount > 0 ? 'bg-blue-600 ring-1 ring-blue-100' : 'bg-red-600 ring-1 ring-red-100'}`}>
                    {bellCount > 99 ? '99+' : bellCount}
                  </span>
                )}
              </button>

              {/* Notification Dropdown */}
              {showNotifications && (
                <div className="fixed left-4 right-4 top-16 sm:absolute sm:left-auto sm:right-0 sm:top-auto sm:mt-3 sm:w-96 bg-white rounded-2xl shadow-2xl border border-gray-100 overflow-hidden z-50 origin-top-right">
                  <div className="p-4 bg-gray-50 border-b flex justify-between items-center">
                    <h3 className="font-bold text-gray-800">Notifications</h3>
                    <span className="text-xs font-black text-white bg-red-600 px-2 py-0.5 rounded-full uppercase tracking-wider">{lowStock.length} Low stock</span>
                  </div>
                  <div className="max-h-[70dvh] sm:max-h-[28rem] overflow-y-auto custom-scrollbar">
                    <ShopUpdatesSection
                      items={shopUpdates.items}
                      newIds={shopUpdates.newIds}
                      canDelete={canDeleteNotifications(user)}
                      onNavigate={() => setShowNotifications(false)}
                      onDelete={shopUpdates.remove}
                    />
                    {lowStock.length === 0 ? (
                      <div className="p-10 text-center">
                        <span className="text-4xl mb-2 block">✅</span>
                        <p className="text-sm text-gray-500 font-medium">Stock levels are perfect!</p>
                      </div>
                    ) : (
                      <div className="divide-y divide-gray-50">
                        <p className="px-4 py-2 text-xs font-bold text-gray-500 uppercase tracking-widest bg-red-50/50">Low Stock 🚩</p>
                        {lowStock.map((p, i) => (
                          <div key={i} className="p-4 hover:bg-gray-50 transition flex justify-between items-center">
                            <div className="flex-1 pr-4">
                              <p className="text-sm font-bold text-gray-800 truncate">{p.name}</p>
                              <p className="text-xs text-red-500 font-medium">Only {p.stock_quantity} remaining</p>
                            </div>
                            <Link to="/inventory" onClick={() => setShowNotifications(false)} className="px-3 py-1 bg-blue-50 text-blue-600 rounded text-xs font-black hover:bg-blue-600 hover:text-white transition uppercase">Restock</Link>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  {lowStock.length > 0 && (
                    <div className="p-3 bg-gray-50 border-t text-center">
                      <Link to="/inventory" onClick={() => setShowNotifications(false)} className="text-xs font-bold text-gray-500 hover:text-blue-600 transition">Go to Inventory Management →</Link>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="h-6 w-px bg-gray-200 hidden sm:block"></div>

            <div className="flex items-center gap-2 sm:gap-3 relative" ref={userDropdownRef}>
              <div className="text-right hidden sm:block">
                <p className="text-sm font-black text-gray-800 leading-none">{user?.username}</p>
                <p className="text-xs text-gray-500 font-bold uppercase mt-1">{user?.role}</p>
              </div>
              <button
                onClick={() => setShowUserDropdown(!showUserDropdown)}
                className="w-10 h-10 rounded-xl bg-gradient-to-br from-blue-600 to-indigo-700 text-white flex items-center justify-center font-black shadow-lg shadow-blue-100 ring-4 ring-blue-50 focus:outline-none focus:ring-blue-200 transition hover:scale-105"
              >
                {user?.username?.charAt(0).toUpperCase()}
              </button>

              {/* User Dropdown */}
              {showUserDropdown && (
                <div className="absolute top-[120%] right-0 w-64 bg-white rounded-xl shadow-2xl border border-gray-100 overflow-hidden z-50 origin-top-right">
                  <div className="p-3.5 border-b border-gray-50 bg-gray-50/50">
                    <p className="text-sm font-black text-gray-800 leading-none">{user?.username}</p>
                    <div className="flex items-center gap-1.5 mt-1">
                      <span className="text-xs text-gray-500 font-bold uppercase">{user?.role}</span>
                      <span className="text-gray-300 text-xs">•</span>
                      <span className="text-xs text-blue-600 font-semibold">{user?.branch_name || 'Main Branch'}</span>
                    </div>
                  </div>

                  {/* Display settings: here on phones, in the header on larger screens */}
                  <div className="p-2 border-b border-gray-100 sm:hidden">
                    <p className="px-2 py-1 text-xs font-bold text-gray-500">Display</p>
                    <button type="button" onClick={toggleSound} className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left text-sm font-semibold text-gray-800 hover:bg-gray-50">
                      <span className="flex items-center gap-2">{soundEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />} Sound effects</span>
                      <span className="text-xs font-bold text-gray-500">{soundEnabled ? 'On' : 'Off'}</span>
                    </button>
                    <button type="button" onClick={() => { setShowUserDropdown(false); setShowThemeModal(true) }} className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left text-sm font-semibold text-gray-800 hover:bg-gray-50">
                      <span className="flex items-center gap-2"><Palette size={16} /> Theme style</span>
                      <span className="text-xs font-bold text-gray-500">{THEME_STYLES.find(t => t.id === themeStyle)?.badge || 'Choose'}</span>
                    </button>
                    <button type="button" onClick={toggleCompactMode} className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left text-sm font-semibold text-gray-800 hover:bg-gray-50">
                      <span className="flex items-center gap-2">Compact view</span>
                      <span className="text-xs font-bold text-gray-500">{compactMode ? 'On' : 'Off'}</span>
                    </button>
                  </div>

                  {/* Multi-Tenant Organization Switcher */}
                  {authorizedShops && authorizedShops.length > 1 && (
                    <div className="p-2 border-b border-gray-100">
                      <p className="px-2 py-1 text-xs font-bold text-gray-500 uppercase tracking-wider">Switch Shop</p>
                      <div className="space-y-0.5 max-h-36 overflow-y-auto">
                        {authorizedShops.map(s => (
                          <button
                            key={s.shop_id}
                            onClick={() => switchTenantContext(s.shop_id)}
                            className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-bold flex items-center justify-between cursor-pointer transition ${
                              String(s.shop_id) === String(user?.shop_id)
                                ? 'bg-blue-50 text-blue-700'
                                : 'text-gray-600 hover:bg-gray-50'
                            }`}
                          >
                            <span className="truncate">{s.shop_name}</span>
                            {String(s.shop_id) === String(user?.shop_id) && <span className="text-xs font-black text-blue-600">✓</span>}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Multi-Branch Switcher */}
                  {branches && branches.length > 1 && (
                    <div className="p-2 border-b border-gray-100">
                      <p className="px-2 py-1 text-xs font-bold text-gray-500 uppercase tracking-wider">Switch Branch</p>
                      <div className="space-y-0.5 max-h-36 overflow-y-auto">
                        {branches.map(b => (
                          <button
                            key={b.id}
                            onClick={() => switchTenantContext(user?.shop_id, b.id)}
                            className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-bold flex items-center justify-between cursor-pointer transition ${
                              String(b.id) === String(user?.branch_id)
                                ? 'bg-indigo-50 text-indigo-700'
                                : 'text-gray-600 hover:bg-gray-50'
                            }`}
                          >
                            <span className="truncate">{b.name}</span>
                            {String(b.id) === String(user?.branch_id) && <span className="text-xs font-black text-indigo-600">✓</span>}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="p-2">
                    {user?.isImpersonating && (
                      <button
                        onClick={() => {
                          stopImpersonating()
                          navigate('/admin/shops')
                        }}
                        className="w-full text-left px-3 py-2 text-xs text-blue-600 hover:bg-blue-50 rounded-lg font-bold flex items-center gap-2 transition mb-1 cursor-pointer"
                      >
                        <span>🔙</span> Exit Shop
                      </button>
                    )}
                    <button
                      onClick={handleLogout}
                      className="w-full text-left px-3 py-2 text-xs text-red-600 hover:bg-red-50 rounded-lg font-bold flex items-center gap-2 transition cursor-pointer"
                    >
                      <span>🚪</span> Logout
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Impersonation Banner */}
        {user?.isImpersonating && (
          <div className="bg-blue-600 text-white px-4 py-2 flex items-center justify-between text-sm shadow-inner z-10 shrink-0">
            <div className="flex items-center gap-2 font-bold">
              <span className="animate-pulse">🕵️‍♂️</span>
              <span>SUPERADMIN MODE: You are currently viewing {shopName}'s POS system.</span>
            </div>
            <button
              onClick={() => {
                stopImpersonating()
                window.location.href = '/superadmin/shops'
              }}
              className="px-3 py-1 bg-white/20 hover:bg-white/30 rounded-lg text-xs font-black uppercase tracking-wider transition cursor-pointer"
            >
              Exit to Superadmin
            </button>
          </div>
        )}

        {/* Global Announcements Banner */}
        {announcements.length > 0 && (
          <div className="flex flex-col shrink-0">
            {announcements.map(ann => (
              <div
                key={ann.id}
                className={`px-4 py-2 flex items-center justify-between text-sm shadow-sm z-10 ${ann.type === 'error' ? 'bg-red-600 text-white' :
                  ann.type === 'warning' ? 'bg-orange-500 text-white' :
                    ann.type === 'success' ? 'bg-emerald-600 text-white' :
                      'bg-blue-600 text-white'
                  }`}
              >
                <div className="flex items-center gap-2 font-medium">
                  <span className="animate-pulse">📢</span>
                  <span>{ann.message}</span>
                </div>
                <button
                  onClick={() => setAnnouncements(announcements.filter(a => a.id !== ann.id))}
                  className="p-1 hover:bg-black/10 rounded-full transition"
                  title="Dismiss"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Global SuperAdmin Broadcast Banner */}
        <BroadcastBanner />
        <ShopUpdatePopup
          item={shopUpdates.popup?.item}
          more={shopUpdates.popup?.more || 0}
          onClose={shopUpdates.closePopup}
          onShowAll={() => { shopUpdates.closePopup(); setShowNotifications(true) }}
        />

        {sessionDisconnected && (
          <div role="alert" className="px-4 py-2.5 bg-red-50 text-red-950 border-b border-red-200 text-sm flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <span className="min-w-0">
              <strong className="font-semibold">Not connected to the server.</strong>{' '}
              Data can&apos;t load or sync until you sign in again with the internet working. Sales on this device are kept.
              <span className="block text-xs mt-0.5" dir="rtl" lang="ur">سرور سے رابطہ نہیں ہے۔ انٹرنیٹ چیک کر کے دوبارہ لاگ ان کریں۔</span>
            </span>
            <button
              type="button"
              onClick={signInAgain}
              className="shrink-0 min-h-[40px] px-4 rounded-lg bg-red-700 hover:bg-red-800 text-white font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700"
            >
              Sign in again
            </button>
          </div>
        )}

        {(syncAttentionCount > 0 || pendingSyncCount > 0) && (
          <div role="status" className="px-4 py-2 bg-amber-50 text-amber-950 border-b border-amber-200 text-sm flex items-center justify-between gap-3">
            <span>
              {pendingSyncCount > 0 && `${pendingSyncCount} offline change${pendingSyncCount === 1 ? '' : 's'} waiting to sync.`}
              {pendingSyncCount > 0 && syncAttentionCount > 0 && ' '}
              {syncAttentionCount > 0 && `${syncAttentionCount} failed change${syncAttentionCount === 1 ? '' : 's'} need review.`}
            </span>
            <Link to="/settings" className="font-semibold underline underline-offset-2 shrink-0">Review sync</Link>
          </div>
        )}

        {/* Main Content Area */}
        <main className="flex-1 overflow-x-hidden overflow-y-auto bg-gray-50 custom-scrollbar relative">
          <div className="mx-auto w-full h-full p-4 md:p-6 lg:p-8">
            {children}
          </div>
        </main>
      </div>

      <style>{`
        .custom-scrollbar::-webkit-scrollbar { width: 4px; }
        .custom-scrollbar::-webkit-scrollbar-track { background: transparent; }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 10px; }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: #94a3b8; }
        @keyframes bounce-slow {
          0%, 100% { transform: translateY(0); }
          50% { transform: translateY(-3px); }
        }
        .animate-bounce-slow { animation: bounce-slow 2s infinite; }

        /* Compact Mode Overrides */
        .compact-mode main > div {
          padding: 0.5rem !important;
          max-width: 100% !important;
        }
        /* only the app's top bar; pages have <header> elements of their own */
        .compact-mode header.app-topbar {
          height: 3rem !important;
        }
        .compact-mode h1 {
          font-size: 1.25rem !important;
          line-height: 1.75rem !important;
        }
        .compact-mode h2 {
          font-size: 1rem !important;
          line-height: 1.5rem !important;
        }
        .compact-mode h3 {
          font-size: 0.875rem !important;
          line-height: 1.25rem !important;
        }
        /* Tables general density */
        .compact-mode table th {
          padding: 0.375rem 0.5rem !important;
          font-size: 0.75rem !important;
        }
        .compact-mode table td {
          padding: 0.375rem 0.5rem !important;
          font-size: 0.75rem !important;
        }
        .compact-mode table td input,
        .compact-mode table td select {
          padding: 0.125rem 0.25rem !important;
          font-size: 0.75rem !important;
        }
        /* Forms, inputs and generic buttons */
        .compact-mode input:not([type="checkbox"]):not([type="radio"]),
        .compact-mode select,
        .compact-mode button:not(.md\\:hidden):not(.pos-floating-btn):not(.fixed):not(.flex-shrink-0) {
          padding-top: 0.375rem !important;
          padding-bottom: 0.375rem !important;
          font-size: 0.75rem !important;
          border-radius: 0.5rem !important;
        }
        .compact-mode select {
          padding-right: 2rem !important;
        }
        /* Grid gap density */
        .compact-mode .grid {
          gap: 0.5rem !important;
        }
        .compact-mode .space-y-6 > * + * {
          margin-top: 0.75rem !important;
        }
        .compact-mode .space-y-4 > * + * {
          margin-top: 0.5rem !important;
        }
        .compact-mode .p-6 {
          padding: 0.75rem !important;
        }
        .compact-mode .p-4 {
          padding: 0.5rem !important;
        }
        .compact-mode .p-3 {
          padding: 0.375rem !important;
        }
        .compact-mode .rounded-2xl {
          border-radius: 0.75rem !important;
        }
        .compact-mode .rounded-xl {
          border-radius: 0.5rem !important;
        }
        /* POS Specific overrides */
        .compact-mode .pos-product-card {
          padding: 0.375rem !important;
          border-radius: 0.5rem !important;
        }
        .compact-mode .pos-product-card p {
          font-size: 0.75rem !important;
        }
        .compact-mode .pos-cart-item {
          padding: 0.375rem !important;
          border-radius: 0.5rem !important;
        }
      `}</style>
      
      {/* OS Design Theme Selector Modal */}
      {showThemeModal && (
        <div role="dialog" aria-modal="true" 
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200"
          onClick={() => setShowThemeModal(false)}
        >
          <div
            className="bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] w-full max-w-2xl rounded-[24px] border border-[#e5e5ea] dark:border-[#2c2c2e] shadow-2xl overflow-hidden flex flex-col max-h-[90dvh]"
            onClick={e => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="p-4 sm:p-5 border-b border-[#e5e5ea] dark:border-[#2c2c2e] flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/40 text-[#0071e3] dark:text-[#2997ff] flex items-center justify-center text-lg shadow-xs">
                  🎨
                </div>
                <div>
                  <h3 className="text-base font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">System Design Language</h3>
                  <p className="text-xs text-[#6e6e73] dark:text-[#98989d]">Choose your preferred operating system visual identity</p>
                </div>
              </div>
              <button
                onClick={() => setShowThemeModal(false)}
                className="w-8 h-8 rounded-full bg-[#f5f5f7] dark:bg-[#2c2c2e] hover:bg-[#e5e5ea] dark:hover:bg-[#3a3a3c] text-[#6e6e73] hover:text-[#1d1d1f] dark:hover:text-white flex items-center justify-center font-bold text-sm transition cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Themes Grid */}
            <div className="p-4 sm:p-5 overflow-y-auto custom-scrollbar">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {THEME_STYLES.map(style => {
                  const isActive = themeStyle === style.id
                  return (
                    <div
                      key={style.id}
                      onClick={() => setThemeStyle(style.id)}
                      data-sound="toggle"
                      className={`p-3.5 rounded-[18px] border-2 transition-all cursor-pointer select-none text-left flex flex-col justify-between relative group ${
                        isActive
                          ? 'border-[#0071e3] dark:border-[#2997ff] bg-blue-50/40 dark:bg-blue-950/30 shadow-md ring-2 ring-blue-500/20'
                          : 'border-[#e5e5ea] dark:border-[#2c2c2e] bg-white dark:bg-[#242426] hover:border-gray-300 dark:hover:border-gray-600 hover:shadow-xs'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2 mb-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-2xl shrink-0">{style.icon}</span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <h4 className="font-bold text-sm text-[#1d1d1f] dark:text-white truncate">{style.name}</h4>
                              <span className="text-xs font-semibold px-1.5 py-0.5 rounded-full bg-black/[0.05] dark:bg-white/[0.08] text-[#6e6e73] dark:text-[#98989d]">
                                {style.badge}
                              </span>
                            </div>
                            <p className="text-xs text-[#6e6e73] dark:text-[#98989d] uppercase font-bold tracking-wider">{style.category}</p>
                          </div>
                        </div>
                        {isActive && (
                          <span className="w-5 h-5 rounded-full bg-[#0071e3] dark:bg-[#2997ff] text-white flex items-center justify-center shrink-0 shadow-xs">
                            <Check size={12} strokeWidth={3} />
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#6e6e73] dark:text-[#98989d] mb-3 leading-relaxed">
                        {style.description}
                      </p>
                      {/* Preview Chips */}
                      <div className="flex items-center gap-2 pt-2 border-t border-black/[0.05] dark:border-white/[0.06]">
                        <span className="w-3 h-3 rounded-full shrink-0 shadow-xs" style={{ backgroundColor: style.accentColor }} />
                        <span className="text-xs font-bold text-[#6e6e73] dark:text-[#98989d]">System Accent</span>
                        <span className="ml-auto text-xs font-bold text-[#0071e3] dark:text-[#2997ff] transition">
                          {isActive ? 'Active ✓' : 'Tap to Apply →'}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* Modal Footer */}
            <div className="p-4 bg-[#f5f5f7] dark:bg-[#161618] border-t border-[#e5e5ea] dark:border-[#2c2c2e] flex items-center justify-between">
              <span className="text-xs text-[#6e6e73] dark:text-[#98989d]">
                Live preview active. Settings persist automatically.
              </span>
              <button
                onClick={() => setShowThemeModal(false)}
                data-sound="click"
                className="px-5 py-2 bg-[#0071e3] hover:bg-[#0077ed] text-white rounded-xl text-xs font-bold transition shadow-xs cursor-pointer active:scale-95"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function NavHeader({ label, collapsed }) {
  if (collapsed) return <li className="my-2 border-b border-[#e5e5ea] dark:border-[#2c2c2e]" />
  return (
    <li className="pt-4 pb-1 px-3">
      <span className="text-xs font-black text-[#6e6e73] dark:text-[#98989d] uppercase tracking-[0.2em]">{label}</span>
    </li>
  )
}

function NavItem({ to, icon, label, active, onClick, locked, collapsed, badge }) {
  return (
    <li>
      <Link
        to={to}
        onClick={onClick}
        title={collapsed ? label + (locked ? " (Locked)" : "") : undefined}
        className={`flex items-center rounded-xl transition-all font-bold text-xs ${
          collapsed ? 'justify-center p-3 mx-1 relative' : 'gap-3 px-3.5 py-2.5'
        } ${
          active
            ? 'bg-[#0071e3] text-white shadow-md shadow-[#0071e3]/30' + (collapsed ? '' : ' translate-x-1')
            : locked
              ? 'text-[#8e8e93] dark:text-[#636366] opacity-50 hover:bg-black/[0.04] dark:hover:bg-white/[0.04]'
              : 'text-[#1d1d1f] dark:text-[#f5f5f7] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] active:scale-95'
        }`}
      >
        <span className={`flex-shrink-0 flex items-center justify-center ${active ? 'text-white' : 'text-[#636366] dark:text-[#98989d]'}`}>{icon}</span>
        {!collapsed && <span className="flex-1 truncate">{label}</span>}
        {!collapsed && badge && (
          <span className="ml-auto px-1.5 py-0.5 bg-red-500 text-white rounded-full text-xs font-black leading-none animate-pulse">
            {badge}
          </span>
        )}
        {collapsed && badge && (
          <span className="absolute top-1 right-1 w-2.5 h-2.5 bg-red-500 rounded-full border-2 border-white dark:border-[#1c1c1e]" />
        )}
        {!collapsed && locked && <Lock size={13} className="ml-auto text-[#8e8e93] dark:text-[#636366]" />}
      </Link>
    </li>
  )
}

export default Layout
