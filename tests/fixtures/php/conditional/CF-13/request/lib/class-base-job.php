<?php
if ( ! class_exists( 'Base_Job' ) ) {
	class Base_Job {
		public function __construct() {
			echo "request base constructor\n";
		}

		public function run() {
			return 'request base run';
		}
	}
}
