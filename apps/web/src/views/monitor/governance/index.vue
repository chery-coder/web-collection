<script setup>
import { onMounted, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { deleteApplication, deleteRelease, loadGovernance, loadReleases, normalizePageResponse, pageLoading, rotateCollectKey, saveApplication, saveRelease, toList, listMcpKeys, createMcpKey, revokeMcpKey, updateMcpKeyApps } from '../../../dashboard.js'
// PRD 04 · 远程采集配置（采集治理内嵌 Tab）
import RemoteConfigPanel from '../../../components/prd/RemoteConfigPanel.vue'
import OverflowTip from '../../../components/OverflowTip.vue'
import { QuestionFilled } from '@element-plus/icons-vue'

const activeTab = ref('apps')

const applications = ref([])
const applicationOptions = ref([])
const appPager = reactive({ page: 1, pageSize: 10, total: 0 })
const appDialog = ref(false)
const releaseDialog = ref(false)
const activeAppId = ref('')
const releases = ref([])
const releasePager = reactive({ page: 1, pageSize: 10, total: 0 })
const releaseForm = reactive({ release: '', status: 'active' })
const appForm = reactive({ appId: '', name: '', platform: 'web', owner: '', enabled: true, sampleRate: 1, replaySampleRate: 1, allowedOrigins: '', blockedTypes: '', blockedNames: '' })
const newCollectKey = ref('')
const collectKeyDialog = ref(false)
const governanceLoading = ref(false)
const governanceError = ref('')
const releaseLoading = ref(false)
const releaseError = ref('')
let governanceRequestId = 0
let releaseRequestId = 0

function normalizeApplication(row = {}) {
  return {
    ...row,
    app_id: row.app_id || row.appId || '',
    name: row.name || row.appName || row.app_id || row.appId || '-',
    platform: row.platform || '-',
    owner: row.owner || '-',
    enabled: row.enabled !== false,
    sample_rate: Number(row.sample_rate ?? row.sampleRate ?? 0),
    replay_sample_rate: Number(row.replay_sample_rate ?? row.replaySampleRate ?? 0),
    release_count: Number(row.release_count ?? row.releaseCount ?? 0)
  }
}

function normalizeRelease(row = {}) {
  return { ...row, release_name: row.release_name || row.releaseName || row.release || '', status: row.status || '-' }
}

async function load() {
  const requestId = ++governanceRequestId
  governanceLoading.value = true
  governanceError.value = ''
  pageLoading.value = true
  try {
    const data = await loadGovernance({
      appPage: appPager.page, appPageSize: appPager.pageSize
    })
    if (requestId !== governanceRequestId) return
    const appData = normalizePageResponse(data.applications, appPager)
    applications.value = appData.items.map(normalizeApplication)
    applicationOptions.value = toList(data.applicationOptions).map(normalizeApplication)
    Object.assign(appPager, appData)
  } catch (error) {
    if (requestId === governanceRequestId && error?.code !== 'ABORT_ERR') governanceError.value = error.message || '采集治理加载失败'
  } finally {
    if (requestId === governanceRequestId) {
      governanceLoading.value = false
      pageLoading.value = false
    }
  }
}

function editApp(row = {}) {
  Object.assign(appForm, {
    appId: row.app_id || row.appId || '', name: row.name || '', platform: row.platform || 'web', owner: row.owner || '', enabled: row.enabled ?? true,
    sampleRate: Number(row.sample_rate ?? row.sampleRate ?? 1), replaySampleRate: Number(row.replay_sample_rate ?? row.replaySampleRate ?? 1),
    allowedOrigins: row.rules_json?.allowedOrigins?.join('\n') || '', blockedTypes: row.rules_json?.blockedTypes?.join(',') || '', blockedNames: row.rules_json?.blockedNames?.join(',') || ''
  })
  appDialog.value = true
}

async function submitApp() {
  await saveApplication({ ...appForm, appId: appForm.appId.trim(), rules: { allowedOrigins: lines(appForm.allowedOrigins), blockedTypes: lines(appForm.blockedTypes), blockedNames: lines(appForm.blockedNames) } })
  appDialog.value = false
  ElMessage.success('应用配置已保存')
  appPager.page = 1
  await load()
}
async function removeApp(row) {
  const confirmed = await ElMessageBox.confirm(
    `确定删除应用"${row.name}"吗？此操作将同步删除该应用所有入库数据（事件、错误、回放、SourceMap、告警历史等），且不可恢复。`,
    '删除应用',
    { type: 'warning', confirmButtonText: '确认删除', cancelButtonText: '取消' }
  ).then(() => true).catch(() => false)
  if (!confirmed) return
  await deleteApplication(row.app_id)
  ElMessage.success('应用已删除')
  if (applications.value.length === 1 && appPager.page > 1) appPager.page--
  await load()
}
function lines(value) { return String(value || '').split(/[,\n]/).map(item => item.trim()).filter(Boolean) }
async function resetKey(row) {
  const confirmed = await ElMessageBox.confirm(
    `确定重置「${row.name || row.app_id}」的采集密钥吗？旧密钥将立即失效，全站 SDK 需更新配置后才能继续上报。`,
    '重置采集密钥',
    { type: 'warning', confirmButtonText: '确认重置', cancelButtonText: '取消' }
  ).then(() => true).catch(() => false)
  if (!confirmed) return
  collectKeyDialog.value = false
  newCollectKey.value = ''
  try {
    newCollectKey.value = (await rotateCollectKey(row.app_id || row.appId)).collectKey
    collectKeyDialog.value = true
  } catch (error) {
    ElMessage.error(error.message || '采集密钥生成失败')
  }
}

// ---- MCP 只读秘钥（mcpk_）----
// 一个秘钥绑定一组应用、只读可过期可吊销；采集秘钥只能上报，不能读数据。
const MCP_ENDPOINT = 'https://web-collection-mcp.jingguohua.cc.cd/mcp'
const mcpKeys = ref([])
const mcpKeysLoading = ref(false)
const mcpKeysError = ref('')
const mcpDialog = ref(false)
const mcpForm = reactive({ name: '', appIds: [], expiresInDays: 90 })
const newMcpKey = ref('')
const mcpEditDialog = ref(false)
const mcpEditForm = reactive({ id: '', name: '', appIds: [] })
async function loadMcpKeys() {
  mcpKeysLoading.value = true
  mcpKeysError.value = ''
  try {
    mcpKeys.value = toList((await listMcpKeys()).items)
  } catch (error) {
    mcpKeys.value = []
    mcpKeysError.value = error.message || 'MCP 秘钥加载失败（需团队 owner/管理员登录，或账号体系关闭时用 ADMIN_API_KEY）'
  } finally {
    mcpKeysLoading.value = false
  }
}
function openMcp(row) {
  const appId = row?.app_id || row?.appId || ''
  Object.assign(mcpForm, { name: appId ? `${appId} 只读秘钥` : '', appIds: appId ? [appId] : [], expiresInDays: 90 })
  newMcpKey.value = ''
  mcpDialog.value = true
}
async function submitMcpKey() {
  if (!mcpForm.name.trim()) return ElMessage.warning('请填写秘钥名称')
  if (!mcpForm.appIds.length) return ElMessage.warning('至少勾选一个应用')
  try {
    const created = await createMcpKey({
      name: mcpForm.name.trim(),
      appIds: [...mcpForm.appIds],
      expiresInDays: Number(mcpForm.expiresInDays) || 90
    })
    newMcpKey.value = created.key
    ElMessage.success('MCP 只读秘钥已生成（仅显示一次）')
    await loadMcpKeys()
  } catch (error) {
    ElMessage.error(error.message || 'MCP 秘钥生成失败')
  }
}
function openMcpEdit(row) {
  Object.assign(mcpEditForm, { id: row.id, name: row.name, appIds: [...(row.appIds || [])] })
  mcpEditDialog.value = true
}
async function submitMcpEdit() {
  if (!mcpEditForm.appIds.length) return ElMessage.warning('至少勾选一个应用')
  try {
    await updateMcpKeyApps(mcpEditForm.id, [...mcpEditForm.appIds])
    ElMessage.success('绑定应用已更新，秘钥不变')
    mcpEditDialog.value = false
    await loadMcpKeys()
  } catch (error) { ElMessage.error(error.message || '更新失败') }
}
async function removeMcpKey(row) {
  const confirmed = await ElMessageBox.confirm(
    `确定吊销 MCP 秘钥「${row.name}」吗？吊销立即生效，使用该秘钥的 MCP 连接将无法再读数据。`,
    '吊销 MCP 秘钥',
    { type: 'warning', confirmButtonText: '确认吊销', cancelButtonText: '取消' }
  ).then(() => true).catch(() => false)
  if (!confirmed) return
  try {
    await revokeMcpKey(row.id)
    ElMessage.success('MCP 秘钥已吊销')
    await loadMcpKeys()
  } catch (error) {
    ElMessage.error(error.message || '吊销失败')
  }
}
const mcpConfigJson = () => JSON.stringify({
  mcpServers: {
    'web-collection': {
      url: MCP_ENDPOINT,
      headers: { Authorization: `Bearer ${newMcpKey.value || 'mcpk_<生成后填入>'}` },
    },
  },
}, null, 2)
async function copyMcpConfig() {
  try {
    await navigator.clipboard.writeText(mcpConfigJson())
    ElMessage.success('MCP 配置已复制')
  } catch {
    ElMessage.error('复制失败')
  }
}
function mcpKeyStatus(row) {
  if (row.revokedAt) return { label: '已吊销', type: 'info' }
  if (Number(row.expiresAt) <= Date.now()) return { label: '已过期', type: 'danger' }
  return { label: '有效', type: 'success' }
}

async function openReleases(row) {
  activeAppId.value = row.app_id || row.appId || ''
  if (!activeAppId.value) return
  releasePager.page = 1
  await loadReleasePage()
  releaseDialog.value = true
}

async function loadReleasePage() {
  if (!activeAppId.value) return
  const requestId = ++releaseRequestId
  releaseLoading.value = true
  releaseError.value = ''
  try {
    const data = await loadReleases(activeAppId.value, releasePager.page, releasePager.pageSize)
    if (requestId !== releaseRequestId) return
    const normalized = normalizePageResponse(data, releasePager)
    releases.value = normalized.items.map(normalizeRelease)
    Object.assign(releasePager, normalized)
  } catch (error) {
    if (requestId === releaseRequestId && error?.code !== 'ABORT_ERR') {
      const msg = error.message === 'Failed to fetch' ? '网络连接异常或服务未响应，请点击重试' : (error.message || '版本列表加载失败')
      releaseError.value = msg
    }
  } finally {
    if (requestId === releaseRequestId) releaseLoading.value = false
  }
}

function formatRate(value) {
  const rate = Number(value)
  return Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : '-'
}

function formatDate(value) {
  const date = new Date(Number(value))
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString()
}

function formatReleaseStatus(status) {
  const map = { active: '活跃', archived: '已归档' }
  return map[status] || status || '-'
}

async function submitRelease() {
  const release = releaseForm.release.trim()
  if (!release) return ElMessage.warning('请输入版本号')
  try {
    await saveRelease(activeAppId.value, release, releaseForm.status)
    releasePager.page = 1
    await loadReleasePage()
    releaseForm.release = ''
    ElMessage.success('版本已保存')
    await load()
  } catch (error) {
    ElMessage.error(error.message || '版本保存失败')
  }
}

async function removeRelease(row) {
  const confirmed = await ElMessageBox.confirm(`确定删除版本"${row.release_name}"吗？SDK 继续上报该版本时会重新出现。`, '删除版本', { type: 'warning' }).then(() => true).catch(() => false)
  if (!confirmed) return
  await deleteRelease(activeAppId.value, row.release_name)
  if (releases.value.length === 1 && releasePager.page > 1) releasePager.page--
  await loadReleasePage()
  ElMessage.success('版本已删除')
  await load()
}

const route = useRoute()

onMounted(async () => {
  await load()
  loadMcpKeys()
  if (route.query.action === 'create') {
    editApp()
  }
})
</script>

<template>
  <div>
    <el-tabs v-model="activeTab">
      <el-tab-pane label="应用管理" name="apps">
        <el-card shadow="never" class="section panel">
          <template #header><div class="panel-head"><b>应用与采样</b><el-button type="primary" @click="editApp()">新增应用</el-button></div></template>
          <el-alert v-if="governanceError" class="table-error" type="error" :title="governanceError" show-icon :closable="false"><template #default><el-button link type="primary" @click="load">重试</el-button></template></el-alert>
          <el-table :data="applications" border v-loading="governanceLoading" empty-text="暂无应用数据" style="width: 100%">
            <el-table-column label="App ID" min-width="140" class-name="nowrap-cell"><template #default="{ row }"><OverflowTip :text="row.app_id" /></template></el-table-column>
            <el-table-column label="应用名称" min-width="150" class-name="nowrap-cell"><template #default="{ row }"><OverflowTip :text="row.name" /></template></el-table-column>
            <el-table-column prop="platform" label="平台" width="110" class-name="nowrap-cell" />
            <el-table-column label="负责人" min-width="110" class-name="nowrap-cell"><template #default="{ row }"><OverflowTip :text="row.owner" /></template></el-table-column>
            <el-table-column label="事件采样率" width="100"><template #default="{ row }">{{ formatRate(row.sample_rate ?? row.sampleRate) }}</template></el-table-column>
            <el-table-column label="回放采样率" width="100"><template #default="{ row }">{{ formatRate(row.replay_sample_rate ?? row.replaySampleRate) }}</template></el-table-column>
            <el-table-column label="版本数" width="80"><template #default="{ row }">{{ row.release_count ?? row.releaseCount ?? 0 }}</template></el-table-column>
            <el-table-column label="状态" width="88" class-name="no-ellipsis"><template #default="{ row }"><el-tag :type="row.enabled ? 'success' : 'info'">{{ row.enabled ? '启用' : '停用' }}</el-tag></template></el-table-column>
            <el-table-column label="操作" class-name="action-cell" width="310" fixed="right"><template #default="{ row }"><el-button link type="primary" @click="editApp(row)">编辑</el-button><el-button link type="primary" @click="openReleases(row)">版本</el-button><el-button link type="success" @click="openMcp(row)">MCP 接入</el-button><el-button link type="warning" @click="resetKey(row)">重置密钥</el-button><el-button link type="danger" @click="removeApp(row)">删除</el-button></template></el-table-column>
          </el-table>
          <el-pagination class="pager" background layout="total, sizes, prev, pager, next" :current-page="appPager.page" :page-size="appPager.pageSize" :page-sizes="[10, 20, 50, 100]" :total="appPager.total" @current-change="value => { appPager.page = value; load() }" @size-change="value => { appPager.page = 1; appPager.pageSize = value; load() }" />
        </el-card>

      </el-tab-pane>

      <el-tab-pane label="MCP 只读秘钥" name="mcp-keys">
        <el-card shadow="never" class="section panel">
          <template #header><div class="panel-head"><b>MCP 只读秘钥（mcpk_）</b><el-button type="primary" @click="openMcp()">生成秘钥</el-button></div></template>
          <el-alert type="info" :closable="false" show-icon title="一个秘钥绑定一组应用，只读、可过期、可吊销；采集秘钥只能上报数据，不能用来读数据。" style="margin-bottom:12px" />
          <el-alert v-if="mcpKeysError" class="table-error" type="error" :title="mcpKeysError" show-icon :closable="false"><template #default><el-button link type="primary" @click="loadMcpKeys">重试</el-button></template></el-alert>
          <el-table :data="mcpKeys" border v-loading="mcpKeysLoading" empty-text="暂无 MCP 秘钥" style="width: 100%">
            <el-table-column label="名称" min-width="150" class-name="nowrap-cell"><template #default="{ row }"><OverflowTip :text="row.name" /></template></el-table-column>
            <el-table-column label="绑定应用" min-width="200"><template #default="{ row }">{{ (row.appIds || []).join(', ') }}</template></el-table-column>
            <el-table-column label="状态" width="88" class-name="no-ellipsis"><template #default="{ row }"><el-tag :type="mcpKeyStatus(row).type">{{ mcpKeyStatus(row).label }}</el-tag></template></el-table-column>
            <el-table-column label="到期时间" width="180" class-name="time-cell"><template #default="{ row }">{{ formatDate(row.expiresAt) }}</template></el-table-column>
            <el-table-column label="最近使用" width="180" class-name="time-cell"><template #default="{ row }">{{ row.lastUsedAt ? formatDate(row.lastUsedAt) : '从未使用' }}</template></el-table-column>
            <el-table-column label="操作" class-name="action-cell" width="150" fixed="right"><template #default="{ row }"><el-button link type="primary" :disabled="!!row.revokedAt" @click="openMcpEdit(row)">编辑绑定</el-button><el-button link type="danger" :disabled="!!row.revokedAt" @click="removeMcpKey(row)">吊销</el-button></template></el-table-column>
          </el-table>
        </el-card>
      </el-tab-pane>

      <el-tab-pane label="采集配置" name="remote-config">
        <RemoteConfigPanel :applications="applicationOptions" />
      </el-tab-pane>
    </el-tabs>

    <el-dialog v-model="appDialog" title="应用配置" width="min(620px, 94vw)">
      <el-form :model="appForm" label-width="110px">
        <el-form-item label="App ID"><el-input v-model="appForm.appId" :disabled="applications.some(item => item.app_id === appForm.appId)" /></el-form-item>
        <el-form-item label="应用名称"><el-input v-model="appForm.name" /></el-form-item>
        <el-form-item label="平台"><el-select v-model="appForm.platform" style="width: 100%"><el-option v-for="item in ['web','electron','flutter','miniapp','uni-app','taro','react-native']" :key="item" :label="item" :value="item" /></el-select></el-form-item>
        <el-form-item label="负责人"><el-input v-model="appForm.owner" /></el-form-item>
        <el-form-item label="启用采集"><el-switch v-model="appForm.enabled" /></el-form-item>
        <el-form-item label="事件采样率"><el-slider v-model="appForm.sampleRate" :min="0" :max="1" :step="0.01" show-input /></el-form-item>
        <el-form-item label="回放采样率"><el-slider v-model="appForm.replaySampleRate" :min="0" :max="1" :step="0.01" show-input /></el-form-item>
        <el-form-item label="可信来源"><el-input v-model="appForm.allowedOrigins" type="textarea" placeholder="每行一个 Origin，例如 https://shop.example.com" /></el-form-item>
        <el-form-item label="禁用事件类型"><el-input v-model="appForm.blockedTypes" placeholder="逗号分隔，例如 log,replay" /></el-form-item>
        <el-form-item label="禁用事件名称"><el-input v-model="appForm.blockedNames" placeholder="逗号分隔" /></el-form-item>
      </el-form>
      <template #footer><el-button @click="appDialog=false">取消</el-button><el-button type="primary" @click="submitApp">保存</el-button></template>
    </el-dialog>
    <el-dialog v-model="collectKeyDialog" title="新采集密钥" width="min(620px, 94vw)"><el-alert type="warning" title="该密钥仅显示一次，请立即复制到 SDK collectKey 配置。" :closable="false" /><el-input :model-value="newCollectKey" readonly style="margin-top:12px" /></el-dialog>

    <el-dialog v-model="mcpEditDialog" :title="`编辑绑定应用 · ${mcpEditForm.name}`" width="min(620px, 94vw)">
      <el-alert type="info" :closable="false" show-icon title="秘钥本身不变，保存后立即生效；取消勾选的应用将无法再用该秘钥查询。" style="margin-bottom:12px" />
      <el-checkbox-group v-model="mcpEditForm.appIds">
        <el-checkbox v-for="app in applicationOptions" :key="app.app_id" :value="app.app_id">{{ app.name }}（{{ app.app_id }}）</el-checkbox>
      </el-checkbox-group>
      <template #footer><el-button @click="mcpEditDialog=false">取消</el-button><el-button type="primary" @click="submitMcpEdit">保存</el-button></template>
    </el-dialog>
    <el-dialog v-model="mcpDialog" width="min(720px, 94vw)">
      <template #header>
        <div class="mcp-dialog-title">生成 MCP 只读秘钥<el-tooltip content="秘钥绑定勾选的应用，只读、可过期、可吊销；明文仅生成时显示一次。" placement="top"><el-icon class="help-icon"><QuestionFilled /></el-icon></el-tooltip></div>
      </template>
      <el-form label-width="96px">
        <el-form-item label="秘钥名称"><el-input v-model="mcpForm.name" placeholder="例如 workspace 只读秘钥" style="max-width:420px" /></el-form-item>
        <el-form-item label="绑定应用">
          <el-checkbox-group v-model="mcpForm.appIds">
            <el-checkbox v-for="app in applicationOptions" :key="app.app_id" :value="app.app_id">{{ app.name }}（{{ app.app_id }}）</el-checkbox>
          </el-checkbox-group>
        </el-form-item>
        <el-form-item label="有效期(天)"><el-input-number v-model="mcpForm.expiresInDays" :min="1" :max="365" /></el-form-item>
      </el-form>
      <el-button type="primary" @click="submitMcpKey">生成秘钥</el-button>
      <template v-if="newMcpKey">
        <el-alert type="warning" title="该秘钥仅显示一次，请立即复制配置到 MCP 客户端。" :closable="false" style="margin-top:12px" />
        <el-input :model-value="newMcpKey" readonly style="margin-top:12px" />
        <el-divider>Claude Desktop / Cursor MCP 配置</el-divider>
        <pre class="code-block">{{ mcpConfigJson() }}</pre>
        <el-button type="primary" style="margin-top: 12px" @click="copyMcpConfig">复制配置</el-button>
      </template>
      <el-divider>端点信息</el-divider>
      <div style="line-height:1.9">
        <div>URL：<code>{{ MCP_ENDPOINT }}</code></div>
        <div>Header：<code>Authorization: Bearer mcpk_…</code></div>
        <div>多应用查询时带 <code>appId</code> 参数，可先用 <code>list_apps</code> 工具查看绑定应用。</div>
      </div>
    </el-dialog>

    <el-dialog v-model="releaseDialog" :title="`${activeAppId} 版本管理`" width="min(680px, 94vw)">
      <el-form inline @submit.prevent="submitRelease">
        <el-form-item label="版本"><el-input v-model="releaseForm.release" placeholder="例如 1.2.0" /></el-form-item>
        <el-form-item label="状态">
          <el-select v-model="releaseForm.status" style="width: 120px">
            <el-option label="活跃" value="active" />
            <el-option label="已归档" value="archived" />
          </el-select>
        </el-form-item>
        <el-form-item><el-button type="primary" @click="submitRelease">添加</el-button></el-form-item>
      </el-form>
      <el-alert v-if="releaseError" class="table-error" type="error" :title="releaseError" show-icon :closable="false"><template #default><el-button link type="primary" @click="loadReleasePage">重试</el-button></template></el-alert>
      <el-table :data="releases" border v-loading="releaseLoading" empty-text="暂无版本数据" style="width: 100%">
        <el-table-column label="版本" min-width="150"><template #default="{ row }"><OverflowTip :text="row.release_name || row.release || '-'" /></template></el-table-column>
        <el-table-column label="状态" width="96" class-name="no-ellipsis">
          <template #default="{ row }">
            <el-tag v-if="row.status === 'active'" type="success" size="small">活跃</el-tag>
            <el-tag v-else-if="row.status === 'archived'" type="info" size="small">已归档</el-tag>
            <span v-else>{{ formatReleaseStatus(row.status) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="首次上报时间" width="180" class-name="time-cell"><template #default="{ row }">{{ formatDate(row.created_at ?? row.createdAt) }}</template></el-table-column>
        <el-table-column label="操作" class-name="action-cell" width="80"><template #default="{ row }"><el-button link type="danger" @click="removeRelease(row)">删除</el-button></template></el-table-column>
      </el-table>
      <el-pagination class="pager" background size="small" layout="total, prev, pager, next" :current-page="releasePager.page" :page-size="releasePager.pageSize" :total="releasePager.total" @current-change="value => { releasePager.page = value; loadReleasePage() }" />
    </el-dialog>
  </div>
</template>

<style scoped>
.table-error { margin-bottom: 12px; }
.mcp-dialog-title { display: flex; align-items: center; font-size: 16px; font-weight: 700; color: var(--c-text); }
</style>
