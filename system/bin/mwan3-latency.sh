#!/bin/sh
# 兼容旧入口：原 mwan3-latency.sh 会每 3 分钟 mwan3 restart，造成断流；
# 现改为不重启 mwan3 的延迟加权调度器。
exec /usr/bin/wan-scheduler.sh "$@"
