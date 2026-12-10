<?php
class Own_Lib {
	public static function viaSelf() { return 'other'; }
	public static function viaName() { return 'other name'; }
	public function shared() { return 'other shared'; }
}
trait Own_Trait { public function fromTrait() { return 'other trait'; } }
