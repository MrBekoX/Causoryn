<?php
require __DIR__ . '/../request/src/lib.php';
require __DIR__ . '/../request/src/user.php';
echo outside(), "\n", (new Own_Child())->go(), "\n", (new Own_User())->fromTrait(), "\n";
$l = new Own_Lib();
echo $l->viaThis(), ' ', get_class(Own_Lib::viaNew()), ' ', get_class(Own_Lib::viaNewStatic()), ' ', Own_Lib::viaName(), "\n";
