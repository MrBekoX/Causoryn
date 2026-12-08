<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

const BASE = '/base';
$name = 'dyn';
Route::get(BASE . '/x', [UserController::class, 'index']);
Route::get("/$name", [UserController::class, 'show']);
