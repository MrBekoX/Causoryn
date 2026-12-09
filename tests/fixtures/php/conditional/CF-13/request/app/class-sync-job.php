<?php
class Sync_Job extends Base_Job {
	public function __construct() {
		parent::__construct();
		$this->prepare();
	}

	public function run() {
		return parent::run() . ' + sync';
	}

	private function prepare() {
	}
}
