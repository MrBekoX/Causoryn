<?php

use PHPUnit\Framework\TestCase;

class SanitizerTest extends TestCase {
	public function test_clean_trims() {
		$this->assertSame( 'v2:x', Acme_Forms_Sanitizer::clean( ' x ' ) );
	}
}
