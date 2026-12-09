<?php
class File_Logger extends Acme_Logger {
	public function open() {
		return self::ready() . ' / ' . parent::ready();
	}
}
