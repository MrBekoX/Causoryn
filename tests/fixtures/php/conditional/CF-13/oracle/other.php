<?php
class Base_Job {
	public function __construct() {
		echo "other base constructor\n";
	}

	public function run() {
		return 'other base run';
	}
}
