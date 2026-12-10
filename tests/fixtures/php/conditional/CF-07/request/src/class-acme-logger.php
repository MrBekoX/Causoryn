<?php

if ( ! class_exists( 'Acme_Logger', false ) ) {
class Acme_Logger {
	private static $instance = null;

	public static function instance() {
		if ( null === self::$instance ) {
			self::$instance = new self();
		}
		return self::$instance;
	}

	public static function make() {
		return new static();
	}

	public static function copy() {
		return new Acme_Logger();
	}

	public function __construct() {
		$this->boot();
	}

	private function boot() {
		self::ready();
	}

	public static function ready() {
		return 'plugin ready';
	}
}
}
