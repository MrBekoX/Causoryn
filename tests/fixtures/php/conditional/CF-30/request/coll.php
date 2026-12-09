<?php
namespace Acme\Support;

use Acme_Ext;

if ( method_exists( Acme_Ext::class, 'sole' ) ) {
	class Acme_Coll extends Acme_Ext {
		public function only1() {
			return $this->sole();
		}
	}
} else {
	class Acme_Coll extends Acme_Ext {
		public function sole() {
			return 'acme-sole';
		}

		public function only1() {
			return $this->sole();
		}
	}
}
