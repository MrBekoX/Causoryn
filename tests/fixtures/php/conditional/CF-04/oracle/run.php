<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/my-plugin.php';
echo my_plugin_sync(), "\n";
$r = new ReflectionClass('My_Sync_Process');
echo 'parent declared in: ', basename($r->getParentClass()->getFileName()), "\n";
