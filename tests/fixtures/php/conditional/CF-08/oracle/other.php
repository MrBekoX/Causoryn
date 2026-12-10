<?php
class Chain_B {
	public static function name() {
		return 'other B(' . Chain_C::label() . ')';
	}
}
class Chain_C {
	public static function label() {
		return 'other C';
	}
}
