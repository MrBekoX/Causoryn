<?php
class SampleTest extends WP_UnitTestCase {
	public function test_sample() {
		$this->assertSame( 'req-utilreq-util', acme_twice() );
	}
}
