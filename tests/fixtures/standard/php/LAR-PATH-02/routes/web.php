<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::get("/double", [UserController::class, 'index']);
Route::get('/con' . 'cat', [UserController::class, 'show']);
