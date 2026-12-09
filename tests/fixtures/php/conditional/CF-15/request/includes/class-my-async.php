<?php
class My_Async extends WP_Async_Request {
	public function go() {
		return $this->dispatch();
	}
}
