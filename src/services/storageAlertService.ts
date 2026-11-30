import { getStorageQuotaAlerts, getAllTenantsWithStorage, getLocalVaultsForAllTenants } from './acronisService.js';
import databaseService from './databaseService.js';
import { createTicket, closeTicket, addTicketComment } from './zohoService.js';
import config from '../config/config.js';

const DEFAULT_THRESHOLD = 80;

export async function syncStorageQuotaAlerts(): Promise<{
  added: number;
  updated: number;
  resolved: number;
  suppressed: number;
}> {
  const acronisAlerts = await getStorageQuotaAlerts();
  const dbAlerts = databaseService.getAllStorageQuotaAlerts(false);

  const acronisAlertIds = new Set(acronisAlerts.map((a) => a.alertId));
  const dbAlertMap = new Map(dbAlerts.map((a: any) => [a.alert_id, a]));

  let added = 0;
  let updated = 0;
  let resolved = 0;
  let suppressed = 0;

  for (const alert of acronisAlerts) {
    const clientMapping = databaseService.lookupClientBySiteName(alert.tenantName);
    const threshold = clientMapping?.storage_threshold ?? DEFAULT_THRESHOLD;

    // Suppress alerts for clients flagged for quota review
    if (clientMapping?.needs_quota_review) {
      suppressed++;
      console.log(`[StorageAlert] Suppressed ${alert.tenantName}: flagged for quota review`);
      continue;
    }

    // StorageQuotaExceeded always alerts regardless of threshold
    const meetsThreshold = alert.alertType === 'StorageQuotaExceeded' || alert.percentUsed >= threshold;

    if (!meetsThreshold) {
      suppressed++;
      console.log(
        `[StorageAlert] Suppressed ${alert.tenantName}: ${alert.percentUsed}% < threshold ${threshold}%`
      );
      continue;
    }

    const isNew = !dbAlertMap.has(alert.alertId);
    const existing = dbAlertMap.get(alert.alertId);

    databaseService.upsertStorageQuotaAlert({
      alert_id: alert.alertId,
      alert_type: alert.alertType,
      tenant_id: alert.tenantId,
      tenant_uuid: alert.tenantUuid,
      tenant_name: alert.tenantName,
      storage_type: alert.storageType,
      percent_used: alert.percentUsed,
      used_bytes: alert.usedBytes,
      quota_bytes: alert.quotaBytes,
      threshold_pct: threshold,
      alerted_at: alert.alertedAt,
    });

    if (isNew) {
      added++;
    } else {
      updated++;
    }

    const needsTicket = isNew || (existing && !existing.zoho_ticket_id);
    if (!needsTicket) continue;

    try {
      const subject = buildSubject(alert);
      const description = buildDescription(alert, threshold, clientMapping?.zoho_account_name);

      if (clientMapping) {
        console.log(
          `[StorageAlert] Matched "${alert.tenantName}" → ${clientMapping.zoho_account_name} (${clientMapping.client_email})`
        );
      } else {
        console.warn(`[StorageAlert] No client mapping for "${alert.tenantName}" — using fallback contact`);
      }

      const priority = alert.alertType === 'StorageQuotaExceeded' || alert.percentUsed >= 90 ? 'High' : 'Medium';

      const zohoTicket = await createTicket({
        subject: clientMapping ? subject : `[UNMATCHED SITE] ${subject}`,
        description: clientMapping
          ? description
          : description + '\n\n<p style="color:#cc0000;"><strong>⚠ No company found in client database for this site. Please add it at /admin.</strong></p>',
        contactEmail: clientMapping?.client_email || 'jreynolds@ttalx.com',
        contactName: clientMapping?.zoho_account_name || alert.tenantName,
        accountId: clientMapping?.zoho_account_id,
        status: 'Open',
        priority,
      });

      console.log(
        `[StorageAlert] Created Zoho ticket ${zohoTicket.ticketNumber} for ${alert.tenantName} (${alert.percentUsed}%)`
      );

      const ticketUrl = `${config.zoho.baseUrl}/agent/${config.zoho.orgSlug}/${config.zoho.departmentSlug}/tickets/details/${zohoTicket.id}`;
      databaseService.updateStorageQuotaAlertZohoTicket(
        alert.alertId,
        zohoTicket.id,
        zohoTicket.ticketNumber,
        ticketUrl
      );
    } catch (err: any) {
      console.error(`[StorageAlert] Failed to create ticket for ${alert.tenantName}:`, err.message);
    }
  }

  // Resolve alerts that cleared in Acronis
  for (const dbAlert of dbAlerts) {
    if (!acronisAlertIds.has(dbAlert.alert_id)) {
      if (dbAlert.zoho_ticket_id) {
        try {
          const resolvedAt = new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
          await addTicketComment(
            dbAlert.zoho_ticket_id,
            `Storage quota alert cleared by Acronis on ${resolvedAt}. Storage usage has returned below threshold.`
          );
          await closeTicket(dbAlert.zoho_ticket_id);
          console.log(`[StorageAlert] Closed Zoho ticket ${dbAlert.zoho_ticket_number} for ${dbAlert.tenant_name}`);
        } catch (err: any) {
          console.error(`[StorageAlert] Failed to close ticket for ${dbAlert.tenant_name}:`, err.message);
        }
      }

      databaseService.resolveStorageQuotaAlert(dbAlert.alert_id);
      resolved++;
    }
  }

  return { added, updated, resolved, suppressed };
}

export async function syncLocalVaultStats(): Promise<{ tenants: number; vaults: number; errors: number }> {
  const tenantVaults = await getLocalVaultsForAllTenants();
  let totalVaults = 0;
  let errors = 0;
  for (const { tenantUuid, vaults } of tenantVaults) {
    if (!tenantUuid) { errors++; continue; }
    for (const v of vaults) {
      try {
        databaseService.upsertLocalVaultStat({
          tenant_uuid: tenantUuid,
          vault_id: v.vaultId,
          vault_name: v.vaultName,
          vault_type: v.vaultType,
          total_bytes: v.totalBytes,
          free_bytes: v.freeBytes,
          pct_used: v.pctUsed,
        });
        totalVaults++;
      } catch {
        errors++;
      }
    }
  }
  console.log(`[VaultSync] Synced ${totalVaults} local vaults across ${tenantVaults.length} tenants (${errors} errors)`);
  return { tenants: tenantVaults.length, vaults: totalVaults, errors };
}

export async function syncLocalVaultAlerts(): Promise<{ added: number; updated: number; resolved: number }> {
  const DEFAULT_LOCAL_THRESHOLD = 80;

  // Get all vault stats and open alerts from DB
  const vaultStatsByTenant = databaseService.getLocalVaultStatsByTenant();
  const openAlerts = databaseService.getAllLocalVaultAlerts(true);
  const openAlertMap = new Map(openAlerts.map((a: any) => [a.alert_id, a]));

  // Build a set of alert IDs that should be open (vault is over threshold)
  const shouldBeOpen = new Set<string>();
  let added = 0;
  let updated = 0;

  for (const [tenantUuid, vaults] of vaultStatsByTenant) {
    const clientMapping = databaseService.lookupClientByTenantUuid(tenantUuid);
    if (!clientMapping) continue;

    const threshold = clientMapping.local_storage_threshold ?? DEFAULT_LOCAL_THRESHOLD;
    const tenantName = clientMapping.site_name;

    for (const vault of vaults) {
      if (!vault.total_bytes || vault.total_bytes <= 0) continue; // skip vaults with no capacity data
      const pctUsed = vault.pct_used ?? 0;
      if (pctUsed < threshold) continue;

      const alertId = `local-vault-${vault.vault_id}`;
      shouldBeOpen.add(alertId);

      const isNew = !openAlertMap.has(alertId);
      databaseService.upsertLocalVaultAlert({
        alert_id: alertId,
        tenant_uuid: tenantUuid,
        tenant_name: tenantName,
        vault_id: vault.vault_id,
        vault_name: vault.vault_name,
        vault_type: vault.vault_type,
        total_bytes: vault.total_bytes,
        free_bytes: vault.free_bytes,
        pct_used: pctUsed,
        threshold_pct: threshold,
      });

      if (isNew) {
        added++;
        // Create Zoho ticket
        try {
          const freeFormatted = vault.free_bytes != null ? formatBytesLocal(vault.free_bytes) : '?';
          const totalFormatted = formatBytesLocal(vault.total_bytes);
          const subject = `Local Backup Storage at ${pctUsed}% — Action Required: ${tenantName}`;
          const description = buildLocalVaultDescription(
            { tenantName, vaultName: vault.vault_name, vaultType: vault.vault_type, pctUsed, freeFormatted, totalFormatted, threshold }
          );
          const priority = pctUsed >= 90 ? 'High' : 'Medium';
          const zohoTicket = await createTicket({
            subject: clientMapping ? subject : `[UNMATCHED SITE] ${subject}`,
            description,
            contactEmail: clientMapping?.client_email || 'jreynolds@ttalx.com',
            contactName: clientMapping?.zoho_account_name || tenantName,
            accountId: clientMapping?.zoho_account_id,
            status: 'Open',
            priority,
          });
          const ticketUrl = `${config.zoho.baseUrl}/agent/${config.zoho.orgSlug}/${config.zoho.departmentSlug}/tickets/details/${zohoTicket.id}`;
          databaseService.updateLocalVaultAlertZohoTicket(alertId, zohoTicket.id, zohoTicket.ticketNumber, ticketUrl);
          console.log(`[LocalVaultAlert] Created ticket ${zohoTicket.ticketNumber} for ${tenantName} vault "${vault.vault_name}" (${pctUsed}%)`);
        } catch (err: any) {
          console.error(`[LocalVaultAlert] Failed to create ticket for ${tenantName}:`, err.message);
        }
      } else {
        updated++;
      }
    }
  }

  // Resolve alerts where vault has dropped below threshold
  let resolved = 0;
  for (const alert of openAlerts) {
    if (shouldBeOpen.has(alert.alert_id)) continue;
    if (alert.zoho_ticket_id) {
      try {
        const resolvedAt = new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
        await addTicketComment(
          alert.zoho_ticket_id,
          `Local backup storage alert cleared on ${resolvedAt}. Disk usage has returned below threshold.`
        );
        await closeTicket(alert.zoho_ticket_id);
        console.log(`[LocalVaultAlert] Closed ticket ${alert.zoho_ticket_number} for ${alert.tenant_name} vault "${alert.vault_name}"`);
      } catch (err: any) {
        console.error(`[LocalVaultAlert] Failed to close ticket for ${alert.tenant_name}:`, err.message);
      }
    }
    databaseService.resolveLocalVaultAlert(alert.alert_id);
    resolved++;
  }

  return { added, updated, resolved };
}

function formatBytesLocal(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function buildLocalVaultDescription(data: {
  tenantName: string;
  vaultName: string;
  vaultType: string;
  pctUsed: number;
  freeFormatted: string;
  totalFormatted: string;
  threshold: number;
}): string {
  return `
<h3>Local Backup Storage Warning</h3>
<p style="color:#e67300;"><strong>⚠ Local backup disk is at ${data.pctUsed}% — act now to avoid backups failing when disk fills up.</strong></p>
<table border="0" cellpadding="5" cellspacing="0">
  <tr><td><strong>Client:</strong></td><td>${data.tenantName}</td></tr>
  <tr><td><strong>Vault:</strong></td><td>${data.vaultName}</td></tr>
  <tr><td><strong>Type:</strong></td><td>${data.vaultType.replace('_', ' ')}</td></tr>
  <tr><td><strong>Disk Used:</strong></td><td>${data.pctUsed}%</td></tr>
  <tr><td><strong>Free Space:</strong></td><td>${data.freeFormatted} of ${data.totalFormatted}</td></tr>
  <tr><td><strong>Alert Threshold:</strong></td><td>${data.threshold}%</td></tr>
</table>

<h4>Recommended Actions</h4>
<ol>
  <li>Log into Acronis and review backup retention policies for this client</li>
  <li>Delete unneeded backup archives if possible</li>
  <li>Consider expanding the backup destination disk if space is consistently low</li>
</ol>

<hr>
<p><em>This ticket was automatically created by the Acronis backup alert sync.</em></p>
  `.trim();
}

export async function takeStorageSnapshots(): Promise<number> {
  const tenants = await getAllTenantsWithStorage(true);
  for (const t of tenants) {
    databaseService.insertStorageSnapshot({
      tenant_uuid: t.tenantUuid,
      site_name: t.tenantName,
      percent_used: t.percentUsed,
      used_bytes: t.usedBytes,
      quota_bytes: t.quotaBytes,
      used_formatted: t.usedFormatted,
      quota_formatted: t.quotaFormatted,
      total_used_bytes: t.totalUsedBytes,
      total_used_formatted: t.totalUsedFormatted,
      alert_type: t.alertType,
    });
  }
  console.log(`[StorageSnapshot] Recorded ${tenants.length} snapshots for ${new Date().toISOString().split('T')[0]}`);
  return tenants.length;
}

function buildSubject(alert: { alertType: string; tenantName: string; percentUsed: number; storageType: string }): string {
  if (alert.alertType === 'StorageQuotaExceeded') {
    return `URGENT: Storage Quota Exceeded — Backups Blocked — ${alert.tenantName}`;
  }
  return `Storage at ${alert.percentUsed}% — Action Required: ${alert.tenantName}`;
}

function buildDescription(
  alert: {
    tenantName: string;
    alertType: string;
    percentUsed: number;
    usedFormatted: string;
    quotaFormatted: string;
    storageType: string;
    alertedAt: string;
  },
  threshold: number,
  accountName?: string
): string {
  const isExceeded = alert.alertType === 'StorageQuotaExceeded';
  const heading = isExceeded ? 'Storage Quota Exceeded' : 'Storage Quota Warning';
  const urgencyNote = isExceeded
    ? '<p style="color:#cc0000;"><strong>⚠ This client\'s storage quota is fully exceeded. Further backups will fail until quota is increased or old backups are deleted (note: deleted backups may take up to 2 weeks to free space).</strong></p>'
    : `<p style="color:#e67300;"><strong>⚠ Storage is at ${alert.percentUsed}% — act now to avoid backups failing. Note: deleted backups may take up to 2 weeks to free space.</strong></p>`;

  return `
<h3>${heading}</h3>
${urgencyNote}
<table border="0" cellpadding="5" cellspacing="0">
  <tr><td><strong>Client:</strong></td><td>${accountName || alert.tenantName}</td></tr>
  <tr><td><strong>Storage Used:</strong></td><td>${alert.usedFormatted} of ${alert.quotaFormatted} (${alert.percentUsed}%)</td></tr>
  <tr><td><strong>Storage Type:</strong></td><td>${alert.storageType}</td></tr>
  <tr><td><strong>Alert Threshold:</strong></td><td>${threshold}%</td></tr>
  <tr><td><strong>First Detected:</strong></td><td>${alert.alertedAt || 'Unknown'}</td></tr>
</table>

<h4>Recommended Actions</h4>
<ol>
  <li>Log into Acronis and review backup retention policies for this client</li>
  <li>Delete unneeded backup archives if possible</li>
  <li>If quota increase is needed, coordinate with management to adjust the storage plan</li>
  <li>Remember: deleted backups can take up to 2 weeks to fully release quota</li>
</ol>

<hr>
<p><em>This ticket was automatically created by the Acronis backup alert sync.</em></p>
  `.trim();
}
