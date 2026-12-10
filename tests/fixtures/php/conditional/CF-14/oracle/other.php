<?php
// Action Scheduler as bundled by another plugin, loaded first
class ActionScheduler_Versions {
	public static function latest() {
		return '3.9';
	}
}
class ActionScheduler_Store {
	public static function instance() {
		return new static();
	}

	public function save() {
		return 'other plugin store';
	}
}
