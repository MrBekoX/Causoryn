<?php
class ActionScheduler_Store {
	public static function instance() {
		return new static();
	}

	public function save() {
		return 'bundled store';
	}
}
