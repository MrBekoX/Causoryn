<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

$route = Route::get('/users', [UserController::class, 'index']);
$route->setUri('/people');
