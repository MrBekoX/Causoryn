<?php
require_once __DIR__ . '/c.php';

class Chain_B {
	public static function name() {
		return 'B(' . Chain_C::label() . ')';
	}
}
