<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::GET('/upper', [UserController::class, 'index']);
Route::Post('/mixed', [UserController::class, 'store']);
