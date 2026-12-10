<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::query('/search', [UserController::class, 'index']);
