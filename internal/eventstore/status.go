// /status.storage 快照（§5.8）：十枚键、disabled 同形状
package eventstore

import "github.com/iMocking/live-layout-plugins/internal/contract"

// Status 返回 /status.storage 块（键序 = StatusBlockKeys）。
func (s *Store) Status() *contract.Object {
	if s == nil {
		return disabledStatus()
	}
	s.stateMu.Lock()
	state := s.state
	driver := s.driver
	reasonCode := s.reasonCode
	lastErrorCode := s.lastErrorCode
	lastWriteTs := s.lastWriteTs
	schemaVersion := s.schemaVersion
	s.stateMu.Unlock()

	var reasonVal, lastErrVal, lastWriteVal *contract.Value = contract.Null(), contract.Null(), contract.Null()
	if reasonCode != "" {
		reasonVal = contract.Str(reasonCode)
	}
	if lastErrorCode != "" {
		lastErrVal = contract.Str(lastErrorCode)
	}
	if lastWriteTs != nil {
		lastWriteVal = contract.Num(float64(*lastWriteTs))
	}
	return contract.ObjectOf(
		"enabled", contract.Bool(s.enabled),
		"state", contract.Str(state),
		"driver", contract.Str(driver),
		"reasonCode", reasonVal,
		"written", contract.Num(float64(s.written.Load())),
		"dropped", contract.Num(float64(s.dropped.Load())),
		"writeErrors", contract.Num(float64(s.writeErrors.Load())),
		"lastErrorCode", lastErrVal,
		"lastWriteTs", lastWriteVal,
		"schemaVersion", contract.Int(schemaVersion),
	)
}

// disabledStatus 是未注入 sink 或配置关闭时的固定快照。
func disabledStatus() *contract.Object {
	return contract.ObjectOf(
		"enabled", contract.Bool(false),
		"state", contract.Str(StateDisabled),
		"driver", contract.Str(""),
		"reasonCode", contract.Null(),
		"written", contract.Int(0),
		"dropped", contract.Int(0),
		"writeErrors", contract.Int(0),
		"lastErrorCode", contract.Null(),
		"lastWriteTs", contract.Null(),
		"schemaVersion", contract.Int(0),
	)
}
