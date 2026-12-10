<?php
if ( ! class_exists( 'Own_Lib', false ) ) {
	class Own_Lib {
		private static function secret() { return 'request secret'; }
		public static function viaSelf() { return self::secret(); }
		public static function viaStatic() { return static::secret(); }
		public static function viaNew() { return new self(); }
		public static function viaNewStatic() { return new static(); }
		public static function viaName() { return Own_Lib::secret(); }
		public function viaThis() { return $this->hidden(); }
		private function hidden() { return 'request hidden'; }
		public function viaParentless() { return $this->shared(); }
		public function shared() { return 'request shared'; }
	}
}
if ( ! trait_exists( 'Own_Trait', false ) ) {
	trait Own_Trait {
		public function fromTrait() { return self::peer() . $this->mine(); }
		private function mine() { return 'trait mine'; }
	}
}
