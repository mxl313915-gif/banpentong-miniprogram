const api = require('../../utils/request')
const qty = require('../../utils/plate-qty')
const session = require('../../utils/session')

const PAGE_SIZE = 20

function pad2(n) { return String(n).padStart(2, '0') }

function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number)
  const last = new Date(y, m, 0).getDate()
  return { dateFrom: `${ym}-01`, dateTo: `${ym}-${pad2(last)}` }
}

function currentMonth() {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`
}

function toViewModel(r) {
  const micros = qty.toMicros(r.panelCount)
  const pending = r.status === 'PENDING_RULE'
  let panelText
  let panelNote = ''
  if (micros == null) {
    panelText = '待定'
    panelNote = '无有效合同规则'
  } else {
    panelText = qty.toDisplay2(micros)
    if (pending) panelNote = '含无规则部件，部分待定'
  }
  const v = r.vehicle || {}
  const bfMap = { PENDING_APPROVAL: '超期补录·待审', APPROVED: '补录已通过', REJECTED: '补录已驳回' }
  return {
    id: r.id,
    title: v.licensePlate || v.vin || '未填写车辆标识',
    subTitle: [v.brand, v.model].filter(Boolean).join(' '),
    storeName: r.storeName,
    completedDate: r.completedDate,
    pending,
    statusText: pending ? '待定·无规则' : '已计算',
    backfillTag: bfMap[r.backfillStatus] || '',
    ruleMismatch: Boolean(r.ruleMismatch),
    panelText,
    panelNote,
    partsText: (r.parts || []).map((p) => p.name).join('、'),
    noPhotoCount: (r.parts || []).filter((p) => p.evidenceStatus === 'NO_PHOTO_EVIDENCE').length,
    note: r.note || ''
  }
}

Page({
  data: {
    month: currentMonth(),
    monthEnd: currentMonth(),
    filterStatus: '',
    items: [],
    page: 1,
    total: 0,
    loading: false,
    finished: false,
    error: ''
  },

  onLoad(options) {
    const patch = {}
    if (options && options.status) patch.filterStatus = options.status
    if (options && options.month && /^\d{4}-\d{2}$/.test(options.month)) patch.month = options.month
    if (Object.keys(patch).length) this.setData(patch)
  },

  onShow() {
    if (!session.ensureLogin()) return
    this.reload()
  },

  onOpenDetail(e) {
    const id = e.currentTarget.dataset.id
    if (id) wx.navigateTo({ url: `/pages/work-detail/work-detail?id=${id}` })
  },

  onPullDownRefresh() {
    this.reload().finally(() => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    if (!this.data.loading && !this.data.finished) this.fetchPage(this.data.page + 1)
  },

  onMonthChange(e) {
    this.setData({ month: e.detail.value })
    this.reload()
  },

  reload() {
    return this.fetchPage(1)
  },

  onRetry() {
    this.fetchPage(this.data.items.length ? this.data.page + 1 : 1)
  },

  async fetchPage(page) {
    // 切换月份/刷新（page=1）允许抢占旧请求，翻页（page>1）防重入
    if (this.data.loading && page > 1) return
    const seq = (this._seq = (this._seq || 0) + 1) // 丢弃过期响应（快速切换月份时）
    this.setData({ loading: true, error: '' })
    try {
      const { dateFrom, dateTo } = monthRange(this.data.month)
      const res = await api.get('/v1/work-records', {
        storeId: session.getCurrentStore() || undefined,
        status: this.data.filterStatus || undefined,
        dateFrom,
        dateTo,
        page,
        pageSize: PAGE_SIZE
      })
      if (seq !== this._seq) return
      const data = res.data || res
      const rows = (data.items || []).map(toViewModel)
      const items = page === 1 ? rows : this.data.items.concat(rows)
      this.setData({
        items,
        page,
        total: data.total || 0,
        finished: items.length >= (data.total || 0)
      })
    } catch (e) {
      if (seq === this._seq) this.setData({ error: e.message || '加载失败，请稍后重试' })
    } finally {
      if (seq === this._seq) this.setData({ loading: false })
    }
  }
})
