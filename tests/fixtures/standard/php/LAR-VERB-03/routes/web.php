<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::match(['get', 'post'], '/form', [UserController::class, 'store']);
