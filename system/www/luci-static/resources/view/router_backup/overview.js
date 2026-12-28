// SPDX-License-Identifier: GPL-2.0
// LuCI: 路由器全量备份与一键恢复
// 后端：luci.router_backup（rpcd）+ router-backup.sh / S01 router-restore

'use strict';
'require view';
'require rpc';
'require ui';

const callList    = rpc.declare({ object: 'luci.router_backup', method: 'list' });
const callStatus  = rpc.declare({ object: 'luci.router_backup', method: 'status' });
const callStart   = rpc.declare({ object: 'luci.router_backup', method: 'start_backup',
                                  params: [ 'mode', 'target' ] });
const callVerify  = rpc.declare({ object: 'luci.router_backup', method: 'verify',
                                  params: [ 'id' ] });
const callRestore = rpc.declare({ object: 'luci.router_backup', method: 'arm_restore',
                                  params: [ 'id', 'mode', 'clean', 'reboot' ] });
const callDelete  = rpc.declare({ object: 'luci.router_backup', method: 'delete',
                                  params: [ 'id' ] });
const callBinList   = rpc.declare({ object: 'luci.router_backup', method: 'bin_list' });
const callBinStatus = rpc.declare({ object: 'luci.router_backup', method: 'bin_status' });
const callBinBackup = rpc.declare({ object: 'luci.router_backup', method: 'bin_backup',
                                    params: [ 'no_payload' ] });
const callBinVerify = rpc.declare({ object: 'luci.router_backup', method: 'bin_verify',
                                    params: [ 'id' ] });
const callBinFlash  = rpc.declare({ object: 'luci.router_backup', method: 'bin_flash',
                                    params: [ 'id', 'confirm' ] });
const callBinDelete = rpc.declare({ object: 'luci.router_backup', method: 'bin_delete',
                                    params: [ 'id' ] });

return view.extend({
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,

	load: function () {
		return Promise.all([ callList(), callStatus(), callBinList(), callBinStatus() ]);
	},

	render: function (data) {
		const listData = data[0] || {};
		const statusData = data[1] || {};
		const binListData = data[2] || {};
		const binStatusData = data[3] || {};
		const view = this;
		let pollTimer = null;

		const statusBox = E('div', { class: 'cbi-section' });
		const listBox = E('div', { class: 'cbi-section' });
		const binStatusBox = E('div', { class: 'cbi-section' });
		const binListBox = E('div', { class: 'cbi-section' });
		let binPollTimer = null;

		const fmtTime = function (t) {
			if (!t)
				return '-';
			return new Date(t * 1000).toLocaleString();
		};

		const stateLabel = function (s) {
			switch (s) {
			case 'running': return _('运行中');
			case 'done': return _('已完成');
			case 'failed': return _('失败');
			case 'verified': return _('刷后校验通过');
			case 'rolled-back': return _('已回滚');
			case 'rollback-failed': return _('回滚失败');
			case 'dry-run-ok': return _('校验通过');
			default: return _('空闲');
			}
		};

		const renderStatus = function (s) {
			statusBox.innerHTML = '';
			const rows = [
				E('tr', {}, [
					E('td', { width: '18%' }, _('状态')),
					E('td', {}, stateLabel(s.state) + (s.action ? ' / ' + s.action : ''))
				]),
				E('tr', {}, [
					E('td', {}, _('最新备份')),
					E('td', {}, s.latest || '-')
				]),
				E('tr', {}, [
					E('td', {}, _('剩余空间')),
					E('td', {}, (s.free_mb != null ? s.free_mb + ' MB' : '-'))
				])
			];
			if (s.log_tail) {
				rows.push(E('tr', {}, [
					E('td', {}, _('日志')),
					E('td', {}, E('pre', {
						style: 'white-space:pre-wrap;max-height:160px;overflow:auto;margin:0'
					}, s.log_tail))
				]));
			}
			statusBox.appendChild(E('table', { class: 'table' }, E('tbody', {}, rows)));
		};

		const renderList = function (d) {
			listBox.innerHTML = '';
			const backups = (d && d.backups) || [];
			const latest = (d && d.latest) || '';
			if (!backups.length) {
				listBox.appendChild(E('p', {}, _('暂无备份。点击“立即全量备份”创建第一份。')));
				return;
			}
			const tbody = E('tbody', {});
			backups.forEach(function (b) {
				const verifyBtn = E('button', {
					class: 'btn cbi-button cbi-button-action',
					click: ui.createHandlerFn(view, function (ev) {
						const btn = ev.currentTarget;
						btn.disabled = true;
						btn.textContent = _('校验中...');
						return callVerify(b.id).then(function (r) {
							if (r && r.ok) {
								ui.addNotification(null, E('p', {}, _('校验已开始，请查看状态。')), 'info');
								return refresh();
							}
							throw new Error((r && r.error) || _('校验启动失败'));
						}).catch(function (e) {
							ui.addNotification(null, E('p', {}, e.message), 'danger');
						}).finally(function () {
							btn.disabled = false;
							btn.textContent = _('校验');
						});
					})
				}, _('校验'));

				const modeSel = E('select', { class: 'cbi-input-select', style: 'max-width:13em' }, [
					E('option', { value: 'full', disabled: !b.data }, _('完整（含数据）')),
					E('option', { value: 'system', disabled: !b.overlay }, _('系统（保留数据）')),
					E('option', { value: 'config', disabled: !b.config }, _('仅配置'))
				]);
				const cleanChk = E('input', { type: 'checkbox' });

				const restoreBtn = E('button', {
					class: 'btn cbi-button cbi-button-apply',
					click: ui.createHandlerFn(view, function (ev) {
						const mode = modeSel.value;
						const modeName = modeSel.options[modeSel.selectedIndex].text;
						if (mode === 'full' && !b.data) {
							ui.addNotification(null, E('p', {}, _('该备份不含 data.tar.gz，不能完整恢复。')), 'warning');
							return;
						}
						if (!confirm(_('将用备份') + ' ' + b.id + _(' 以模式“') + modeName +
							_('”恢复，并立即重启。确定继续？')))
							return;
						const btn = ev.currentTarget;
						btn.disabled = true;
						btn.textContent = _('恢复中...');
						return callRestore(b.id, mode, cleanChk.checked, true).then(function (r) {
							if (r && r.ok) {
								ui.addNotification(null, E('p', {},
									_('已写入恢复请求（模式：') + modeName + _('），系统将在几秒内重启；S01 会先自动验证再恢复。')), 'warning');
								if (ui.awaitReconnect)
									ui.awaitReconnect();
								else
									setTimeout(function () { location.reload(); }, 10000);
							}
							else {
								throw new Error((r && r.error) || _('恢复请求失败'));
							}
						}).catch(function (e) {
							btn.disabled = false;
							btn.textContent = _('恢复');
							ui.addNotification(null, E('p', {}, e.message), 'danger');
						});
					})
				}, _('恢复'));

				const deleteBtn = E('button', {
					class: 'btn cbi-button cbi-button-remove',
					click: ui.createHandlerFn(view, function (ev) {
						if (!confirm(_('删除备份') + ' ' + b.id + _('？此操作不可撤销。')))
							return;
						return callDelete(b.id).then(function (r) {
							if (r && r.ok)
								return refresh();
							throw new Error((r && r.error) || _('删除失败'));
						}).catch(function (e) {
							ui.addNotification(null, E('p', {}, e.message), 'danger');
						});
					})
				}, _('删除'));

				if (!b.manifest) {
					restoreBtn.disabled = true;
					verifyBtn.disabled = true;
					modeSel.disabled = true;
					cleanChk.disabled = true;
					restoreBtn.title = _('备份未完成：MANIFEST 缺失');
					verifyBtn.title = _('备份未完成：MANIFEST 缺失');
				}
				else {
					modeSel.value = b.data ? 'full' : (b.overlay ? 'system' : 'config');
				}

				tbody.appendChild(E('tr', {}, [
					E('td', {}, b.id + (b.id === latest ? ' ' + _('(最新)') : '')),
					E('td', {}, fmtTime(b.mtime)),
					E('td', {}, (b.size_mb != null ? b.size_mb + ' MB' : '-')),
					E('td', {}, b.data ? _('含数据') : _('仅系统')),
					E('td', {}, b.manifest ? _('OK') : _('缺失')),
					E('td', {}, [ verifyBtn, ' ', restoreBtn, ' ', modeSel, ' ',
						E('label', { style: 'white-space:nowrap' }, [ cleanChk, _(' 清空overlay') ]), ' ', deleteBtn ])
				]));
			});
			listBox.appendChild(E('table', { class: 'table' }, [
				E('thead', {}, E('tr', {}, [
					E('th', {}, _('备份 ID')),
					E('th', {}, _('时间')),
					E('th', {}, _('大小')),
					E('th', {}, _('数据')),
					E('th', {}, _('MANIFEST')),
					E('th', {}, _('操作'))
				])),
				tbody
			]));
		};

		const renderBinStatus = function (s) {
			binStatusBox.innerHTML = '';
			const rows = [
				E('tr', {}, [
					E('td', { width: '18%' }, _('状态')),
					E('td', {}, stateLabel(s.state) + (s.action ? ' / ' + s.action : ''))
				]),
				E('tr', {}, [ E('td', {}, _('步骤')), E('td', {}, s.step || '-') ]),
				E('tr', {}, [ E('td', {}, _('当前包')), E('td', {}, s.id || '-') ]),
				E('tr', {}, [ E('td', {}, _('剩余空间')),
					E('td', {}, (s.free_mb != null ? s.free_mb + ' MB' : '-')) ])
			];
			if (s.state === 'verified')
				rows.push(E('tr', {}, [ E('td', {}, _('结论')),
					E('td', {}, E('strong', {}, _('刷后校验通过。请立即手动重启；系统不会自动重启。'))) ]));
			else if (s.state === 'rolled-back')
				rows.push(E('tr', {}, [ E('td', {}, _('结论')),
					E('td', {}, _('刷后校验失败，已自动回滚到刷前 NAND 快照，未重启。')) ]));
			else if (s.state === 'rollback-failed')
				rows.push(E('tr', {}, [ E('td', {}, _('结论')),
					E('td', {}, E('strong', {}, _('回滚失败！请勿重启，立即用 U-Boot 恢复。'))) ]));
			else if (s.state === 'failed')
				rows.push(E('tr', {}, [ E('td', {}, _('错误')), E('td', {}, s.error || '-') ]));
			if (s.log_tail)
				rows.push(E('tr', {}, [ E('td', {}, _('日志')), E('td', {}, E('pre', {
					style: 'white-space:pre-wrap;max-height:160px;overflow:auto;margin:0'
				}, s.log_tail)) ]));
			if (s.postflash_tail)
				rows.push(E('tr', {}, [ E('td', {}, _('首启恢复日志')), E('td', {}, E('pre', {
					style: 'white-space:pre-wrap;max-height:120px;overflow:auto;margin:0'
				}, s.postflash_tail)) ]));
			binStatusBox.appendChild(E('table', { class: 'table' }, E('tbody', {}, rows)));
		};

		const renderBinList = function (d) {
			binListBox.innerHTML = '';
			const bins = (d && d.bins) || [];
			const latest = (d && d.latest) || '';
			if (!bins.length) {
				binListBox.appendChild(E('p', {}, _('暂无 .bin 刷机包。点击“立即生成 .bin”创建。')));
				return;
			}
			const tbody = E('tbody', {});
			bins.forEach(function (b) {
				const verifyBtn = E('button', {
					class: 'btn cbi-button cbi-button-action',
					click: ui.createHandlerFn(view, function (ev) {
						const btn = ev.currentTarget;
						btn.disabled = true;
						btn.textContent = _('校验中...');
						return callBinVerify(b.id).then(function (r) {
							if (r && r.ok) {
								ui.addNotification(null, E('p', {}, _('校验任务已启动。')), 'info');
								return refreshBin();
							}
							throw new Error((r && r.error) || _('校验启动失败'));
						}).catch(function (e) {
							ui.addNotification(null, E('p', {}, e.message), 'danger');
						}).finally(function () {
							btn.disabled = false;
							btn.textContent = _('校验');
						});
					})
				}, _('校验'));

				const flashBtn = E('button', {
					class: 'btn cbi-button cbi-button-apply',
					click: ui.createHandlerFn(view, function (ev) {
						if (!confirm(_('将把 ') + b.id + _(' 写入 NAND（mtd14）。刷入期间不要断电；完成后不会自动重启，失败会自动回滚。确定继续？')))
							return;
						const btn = ev.currentTarget;
						btn.disabled = true;
						btn.textContent = _('刷入中...');
						return callBinFlash(b.id, 'FLASH').then(function (r) {
							if (r && r.ok) {
								ui.addNotification(null, E('p', {},
									_('刷机任务已启动。请在状态区等待“刷后校验通过”，期间不要断电。')), 'warning');
								return refreshBin();
							}
							throw new Error((r && r.error) || _('刷入启动失败'));
						}).catch(function (e) {
							ui.addNotification(null, E('p', {}, e.message), 'danger');
						}).finally(function () {
							btn.disabled = false;
							btn.textContent = _('刷入');
						});
					})
				}, _('刷入'));

				const delBtn = E('button', {
					class: 'btn cbi-button cbi-button-remove',
					click: ui.createHandlerFn(view, function (ev) {
						if (!confirm(_('删除刷机包 ') + b.id + _('？')))
							return;
						return callBinDelete(b.id).then(function (r) {
							if (r && r.ok)
								return refreshBin();
							throw new Error((r && r.error) || _('删除失败'));
						}).catch(function (e) {
							ui.addNotification(null, E('p', {}, e.message), 'danger');
						});
					})
				}, _('删除'));

				tbody.appendChild(E('tr', {}, [
					E('td', {}, b.id + (b.id === latest ? ' ' + _('(最新)') : '')),
					E('td', {}, fmtTime(b.mtime)),
					E('td', {}, (b.size_mb != null ? b.size_mb + ' MB' : '-')),
					E('td', {}, b.sha256 ? b.sha256.substr(0, 16) + '…' : '-'),
					E('td', {}, b.payload ? _('含') : _('不含')),
					E('td', {}, b.verified ? _('已完成') : '-'),
					E('td', {}, [ verifyBtn, ' ', flashBtn, ' ', delBtn ])
				]));
			});
			binListBox.appendChild(E('table', { class: 'table' }, [
				E('thead', {}, E('tr', {}, [
					E('th', {}, _('刷机包 ID')),
					E('th', {}, _('时间')),
					E('th', {}, _('大小')),
					E('th', {}, _('SHA256')),
					E('th', {}, _('运行时')),
					E('th', {}, _('刷后校验')),
					E('th', {}, _('操作'))
				])),
				tbody
			]));
		};

		const refreshBin = function () {
			return Promise.all([ callBinList(), callBinStatus() ]).then(function (r) {
				const d = r[0] || {};
				const s = r[1] || {};
				renderBinStatus(s);
				renderBinList(d);
				if (s.state === 'running')
					startBinPoll();
				else
					stopBinPoll();
				return true;
			}).catch(function (e) {
				ui.addNotification(null, E('p', {}, e.message), 'danger');
				return false;
			});
		};

		const startBinPoll = function () {
			if (binPollTimer)
				return;
			binPollTimer = setInterval(function () { refreshBin(); }, 2000);
		};

		const stopBinPoll = function () {
			if (binPollTimer) {
				clearInterval(binPollTimer);
				binPollTimer = null;
			}
		};

		const withPayload = E('input', { type: 'checkbox', checked: 'checked' });
		const binBackupBtn = E('button', {
			class: 'btn cbi-button cbi-button-action',
			click: ui.createHandlerFn(view, function (ev) {
				const np = !withPayload.checked;
				const msg = np
					? _('将生成不含完整运行时的 .bin（约 150MB），继续？')
					: _('将生成含完整运行时 payload 的 .bin（约 1GB，耗时数分钟），继续？');
				if (!confirm(msg))
					return;
				const btn = ev.currentTarget;
				btn.disabled = true;
				btn.textContent = _('启动中...');
				return callBinBackup(np).then(function (r) {
					if (r && r.ok) {
						ui.addNotification(null, E('p', {}, _('制作任务已启动，完成后会自动校验。')), 'info');
						return refreshBin();
					}
					throw new Error((r && r.error) || _('启动失败'));
				}).catch(function (e) {
					ui.addNotification(null, E('p', {}, e.message), 'danger');
				}).finally(function () {
					btn.disabled = false;
					btn.textContent = _('立即生成 .bin');
				});
			})
		}, _('立即生成 .bin'));

		const binRefreshBtn = E('button', {
			class: 'btn cbi-button',
			click: ui.createHandlerFn(view, function () { return refreshBin(); })
		}, _('刷新'));

		const refresh = function () {
			return Promise.all([ callList(), callStatus() ]).then(function (r) {
				const d = r[0] || {};
				const s = r[1] || {};
				renderStatus(s);
				renderList(d);
				if (s.state === 'running')
					startPoll();
				else
					stopPoll();
				return true;
			}).catch(function (e) {
				ui.addNotification(null, E('p', {}, e.message), 'danger');
				return false;
			});
		};

		const startPoll = function () {
			if (pollTimer)
				return;
			pollTimer = setInterval(function () { refresh(); }, 2000);
		};

		const stopPoll = function () {
			if (pollTimer) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
		};

		const backupMode = E('select', { class: 'cbi-input-select', style: 'max-width:14em' }, [
			E('option', { value: 'full' }, _('完整（系统+数据）')),
			E('option', { value: 'system' }, _('系统（不含数据）')),
			E('option', { value: 'config' }, _('仅配置'))
		]);

		const backupBtn = E('button', {
			class: 'btn cbi-button cbi-button-action',
			click: ui.createHandlerFn(view, function (ev) {
				const mode = backupMode.value;
				const modeName = backupMode.options[backupMode.selectedIndex].text;
				if (!confirm(_('将按模式“') + modeName + _('”备份到 /mnt/data/router-backup，继续？')))
					return;
				const btn = ev.currentTarget;
				btn.disabled = true;
				btn.textContent = _('启动中...');
				return callStart(mode, '/mnt/data/router-backup').then(function (r) {
					if (r && r.ok) {
						ui.addNotification(null, E('p', {}, _('备份任务已启动，完成后会自动校验完整性。')), 'info');
						return refresh();
					}
					throw new Error((r && r.error) || _('备份启动失败'));
				}).catch(function (e) {
					ui.addNotification(null, E('p', {}, e.message), 'danger');
				}).finally(function () {
					btn.disabled = false;
					btn.textContent = _('立即备份');
				});
			})
		}, _('立即备份'));

		const refreshBtn = E('button', {
			class: 'btn cbi-button',
			click: ui.createHandlerFn(view, function () { return refresh(); })
		}, _('刷新'));

		renderStatus(statusData);
		renderList(listData);
		renderBinStatus(binStatusData);
		renderBinList(binListData);
		if (statusData.state === 'running')
			startPoll();
		if (binStatusData.state === 'running')
			startBinPoll();
		window.addEventListener('beforeunload', stopPoll);
		window.addEventListener('beforeunload', stopBinPoll);

		return E('div', {}, [
			E('h2', {}, _('路由器全量备份与恢复')),
			E('p', {}, _('先选择备份模式，再执行备份；备份完成后会自动校验 MANIFEST。恢复模式由每个备份行单独选择，恢复前自动验证，恢复后重启前自检，失败自动回滚且不重启。')),
			E('div', { class: 'cbi-section' }, [
				E('label', { style: 'white-space:nowrap' }, [ _('备份模式：'), backupMode ]), ' ',
				backupBtn, ' ', refreshBtn,
				E('p', { class: 'cbi-section-descr' },
					_('完整=overlay+配置+固件+/mnt/data（Docker/OpenBox/DSH/iStore）；系统=overlay+配置+固件，不覆盖数据；仅配置=只备份 /etc 等配置。完整恢复要求备份含 data.tar.gz。'))
			]),
			E('h2', {}, _('当前状态')),
			statusBox,
			E('h2', {}, _('备份列表')),
			listBox,
			E('h2', {}, _('U-Boot 刷机包 (.bin)')),
			E('p', {}, _('把当前系统 + 配置 + 面板（OpenBox/DSH/Cloudflare/mwan3）打包成与原厂同格式的裸 UBI 镜像，可用 U-Boot 网页刷入；不含 iStore 大程序与 Docker 容器。刷入前逐项校验，刷入后逐卷读回校验，失败自动回滚，且不会自动重启。')),
			E('div', { class: 'cbi-section' }, [
				E('label', { style: 'white-space:nowrap' }, [ withPayload, _(' 同时打包完整运行时 payload（DSH/OpenBox，约 1GB）') ]), ' ',
				binBackupBtn, ' ', binRefreshBtn,
				E('p', { class: 'cbi-section-descr' },
					_('不勾选：生成约 150MB 的配置包，U 盘 sda1 被重置时也能启动到完整配置；勾选：额外生成 payload，首启自动把它恢复到 sda1 再切回 USB overlay。'))
			]),
			E('h2', {}, _('刷机包状态')),
			binStatusBox,
			E('h2', {}, _('刷机包列表')),
			binListBox,
			E('p', { class: 'cbi-section-descr' },
				_('U-Boot 网页刷入：断电 → 按住复位键上电 → 电脑设为 192.168.1.2/24 接 LAN → 浏览器打开 192.168.1.1 → 选择 U 盘 router-backup/bin 下的 .bin 上传。刷入完成后不要立即断电；本页“一键刷入”会在重启前做最后验证。'))
		]);
	}
});
