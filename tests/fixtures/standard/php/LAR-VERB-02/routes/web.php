<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::any('/anything', [UserController::class, 'index']);
