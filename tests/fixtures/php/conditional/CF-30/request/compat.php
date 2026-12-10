<?php
class Acme_Base {
	public static function x() {
		return 'base-x';
	}

	public function y() {
		return 'base-y';
	}
}

if ( ! empty( $GLOBALS['acme_modern'] ) ) {
	class Acme_Compat extends Acme_Base {
		public static function f() {
			return self::x();
		}

		public function g() {
			return $this->y();
		}

		public static function h() {
			return Acme_Compat::x();
		}

		public static function make() {
			return new self();
		}
	}
} else {
	class Acme_Compat {
		public function __construct() {
		}

		public static function x() {
			return 'compat-x';
		}

		public function y() {
			return 'compat-y';
		}

		public static function f() {
			return self::x();
		}

		public function g() {
			return $this->y();
		}

		public static function h() {
			return Acme_Compat::x();
		}

		public static function make() {
			return new self();
		}
	}
}

if ( ! empty( $GLOBALS['acme_modern'] ) ) {
	class Acme_Both extends Acme_Base {
		public static function x() {
			return 'both-modern-x';
		}

		public static function f() {
			return self::x();
		}

		public function g() {
			return $this->y();
		}

		public function y() {
			return 'both-modern-y';
		}
	}
} else {
	class Acme_Both {
		public static function x() {
			return 'both-legacy-x';
		}

		public static function f() {
			return self::x();
		}

		public function g() {
			return $this->y();
		}

		public function y() {
			return 'both-legacy-y';
		}
	}
}

if ( ! empty( $GLOBALS['acme_modern'] ) ) {
	class Acme_Same extends Acme_Base {
		public function g() {
			return 'modern ' . $this->y();
		}
	}
} else {
	class Acme_Same extends Acme_Base {
		public function g() {
			return 'legacy ' . $this->y();
		}
	}
}
