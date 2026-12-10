<?php
abstract class WP_Background_Process extends WP_Async_Request {
	public function save() {
		return 'bundled save';
	}
}
