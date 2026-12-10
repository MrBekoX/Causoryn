<?php
class Own_User {
	use Own_Trait;
	public static function peer() { return 'user peer'; }
}
class Own_Child extends Own_Lib {
	public function go() { return $this->shared() . self::viaSelf() . parent::viaName(); }
}
function outside() { return Own_Lib::viaSelf() . (new Own_Lib())->shared(); }
